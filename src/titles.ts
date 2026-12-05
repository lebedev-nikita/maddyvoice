import { DateTime, Effect, Schema } from "effect";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError, attempt, Settings } from "./core.ts";
import { listJobs, runSql, Store, type Job } from "./database.ts";
import { commentsReadyAt, titleGenerationVersion, Topics, topicTitle } from "./topic.ts";
import { YouTube } from "./youtube.ts";
import { Notifier } from "./notify.ts";
import { VideoTags } from "./video-tags.ts";
import { thumbnailText, Thumbnails } from "./thumbnail.ts";
import {
  episodeHead,
  episodeMetadata,
  episodeNumber,
  episodeThumbnailVoice,
  regenerateEpisodes,
} from "./episode-queue.ts";

const TitleJob = Schema.Struct({
  job_id: Schema.String,
  video_id: Schema.String,
  status: Schema.Literals(["pending", "applied", "manual", "review"]),
  transcript: Schema.NullOr(Schema.String),
  topic: Schema.NullOr(Schema.String),
  thumbnail_quote: Schema.NullOr(Schema.String),
  thumbnail_applied_quote: Schema.NullOr(Schema.String),
  tags: Schema.NullOr(Schema.fromJsonString(VideoTags.fields.tags)),
  generation_version: Schema.BigInt,
  title: Schema.NullOr(Schema.String),
  attempts: Schema.BigInt,
  next_attempt: Schema.BigInt,
  error: Schema.NullOr(Schema.String),
  created_at: Schema.String,
  updated_at: Schema.String,
});
type TitleJob = typeof TitleJob.Type;

export const listTitles = Effect.fn("listTitles")(function* () {
  const { db } = yield* Store;
  const { channel } = yield* Settings;
  return yield* attempt("Read video title queue", async () =>
    Schema.decodeUnknownSync(Schema.Array(TitleJob))(
      await db.query`SELECT video_titles.* FROM video_titles JOIN jobs ON jobs.id=video_titles.job_id
    WHERE jobs.channel=${channel} ORDER BY jobs.published_at`,
    ),
  );
});

const queueTitles = Effect.fn("queueTitles")(function* (now: DateTime.Utc) {
  const { channel } = yield* Settings;
  const iso = DateTime.formatIso(now);
  yield* runSql(
    "Queue titles for uploaded videos",
    `INSERT INTO video_titles
    (job_id, video_id, created_at, updated_at, next_attempt)
    SELECT id, youtube_id, ?, ?, ? FROM jobs WHERE status='uploaded' AND youtube_id IS NOT NULL
      AND channel=? AND (episode_id IS NULL OR episode_id=id) ON CONFLICT DO NOTHING`,
    [iso, iso, DateTime.toEpochMillis(now) + 15 * 60_000, channel],
  );
  const uploaded = new Set(
    (yield* listJobs()).filter((job) => job.status === "uploaded").map((job) => job.id),
  );
  for (const item of yield* listTitles()) {
    if (!uploaded.has(item.job_id) || item.status !== "applied" || !item.topic) continue;
    if (
      item.generation_version === BigInt(titleGenerationVersion) &&
      item.title === topicTitle(item.topic) &&
      (!item.thumbnail_quote ||
        item.thumbnail_applied_quote === thumbnailText(item.thumbnail_quote))
    )
      continue;
    // Retain the previous title for remote reconciliation, including after a lost response.
    yield* runSql(
      "Queue saved metadata update",
      "UPDATE video_titles SET status='pending', next_attempt=0, error=NULL, updated_at=? WHERE job_id=? AND status='applied'",
      [iso, item.job_id],
    );
  }
});

export const regenerateTitles = Effect.fn("regenerateTitles")(function* () {
  yield* queueTitles(yield* DateTime.now);
  yield* regenerateEpisodes();
  yield* runSql(
    "Queue title regeneration without discarding remote reconciliation state",
    `UPDATE video_titles SET status='pending',generation_version=0,next_attempt=0,error=NULL
      WHERE status IN ('pending','applied') AND job_id IN (SELECT id FROM jobs WHERE status='uploaded' AND channel=?)`,
    [(yield* Settings).channel],
  );
});

const reserveCaptionCheck = Effect.fn("reserveCaptionCheck")(function* (day: string) {
  const { db } = yield* Store;
  // Reserve the worst case of 50 (list) + 200 (download) before any caption request.
  // Twelve checks cap caption usage at 3000 units per UTC day, including failures.
  return yield* attempt("Reserve YouTube caption quota", async () => {
    const result = await db.query`INSERT INTO title_caption_budget(day, checks) VALUES(${day}, 1)
      ON CONFLICT(day) DO UPDATE SET checks=checks+1 WHERE checks<12`.run();
    return result.changes === 1n;
  });
});

const readTranscript = Effect.fn("readTranscript")(function* (
  item: TitleJob,
  job: Job,
  now: DateTime.Utc,
) {
  if (item.transcript) return item.transcript;
  const client = yield* (yield* YouTube).load();
  const iso = DateTime.formatIso(now);
  if (!(yield* reserveCaptionCheck(iso.slice(0, 10)))) {
    const tomorrow = DateTime.startOf(DateTime.add(now, { days: 1 }), "day");
    yield* runSql(
      "Wait for next caption quota day",
      "UPDATE video_titles SET next_attempt=?, error=? WHERE job_id=?",
      [
        DateTime.toEpochMillis(tomorrow),
        "Daily caption budget reached; waiting until tomorrow UTC",
        job.id,
      ],
    );
    return;
  }
  const text = yield* attempt("Read YouTube speech captions", (signal) =>
    client.captions(job, signal),
  );
  if (!text) {
    const minutes = [15, 30, 60, 120, 360, 720, 1440][Math.min(Number(item.attempts), 6)] ?? 1440;
    yield* runSql(
      "Wait for automatic captions",
      `UPDATE video_titles SET attempts=attempts+1,
        next_attempt=?, error=?, updated_at=? WHERE job_id=?`,
      [
        DateTime.toEpochMillis(now) + minutes * 60_000,
        "Russian YouTube captions are not ready",
        iso,
        job.id,
      ],
    );
    return;
  }
  yield* runSql(
    "Cache captions before topic generation",
    "UPDATE video_titles SET transcript=?, updated_at=? WHERE job_id=?",
    [text, iso, job.id],
  );
  return text;
});

const waitForComments = Effect.fn("waitForComments")(function* (
  item: TitleJob,
  job: Job,
  now: DateTime.Utc,
) {
  if (item.topic && item.generation_version === BigInt(titleGenerationVersion)) return false;
  // Episode titles come from transcripts and the names dictionary, not comments.
  if (episodeHead(job)) return false;
  const readyAt = commentsReadyAt(job.published_at);
  if (DateTime.toEpochMillis(now) >= readyAt) return false;
  yield* runSql(
    "Wait for Telegram comments to accumulate",
    "UPDATE video_titles SET next_attempt=?, error=?, updated_at=? WHERE job_id=?",
    [
      readyAt,
      "Waiting one hour after Telegram publication for comments",
      DateTime.formatIso(now),
      job.id,
    ],
  );
  return true;
});

const currentTopic = Effect.fn("currentTopic")(function* (
  item: TitleJob,
  job: Job,
  now: DateTime.Utc,
) {
  if (item.generation_version === BigInt(titleGenerationVersion) && item.topic)
    return {
      topic: item.topic,
      thumbnailQuote: item.thumbnail_quote,
      tags: item.tags ?? undefined,
    };
  let generated: { topic: string; thumbnailQuote: string; tags: readonly string[] };
  if (episodeHead(job)) generated = yield* episodeMetadata(job);
  else {
    const text = yield* readTranscript(item, job, now);
    if (!text) return;
    generated = yield* (yield* Topics).summarize(text, {
      channel: job.channel,
      messageId: job.message_id.toString(),
      publishedAt: job.published_at,
    });
  }
  const { topic, thumbnailQuote, tags } = generated;
  // Retain the previous remote title until the write is confirmed.
  yield* runSql(
    "Save video metadata and discard transcript",
    `UPDATE video_titles SET topic=?, thumbnail_quote=?, tags=?, generation_version=?,
      transcript=NULL, updated_at=? WHERE job_id=?`,
    [
      topic,
      thumbnailQuote,
      JSON.stringify(tags),
      titleGenerationVersion,
      DateTime.formatIso(now),
      job.id,
    ],
  );
  return { topic, thumbnailQuote, tags };
});

const applyThumbnail = Effect.fn("applyThumbnail")(function* (
  item: TitleJob,
  job: Job,
  quote: string | null,
) {
  if (!quote) return;
  const text = thumbnailText(quote);
  if (item.thumbnail_applied_quote === text) return;
  const thumbnails = yield* Thumbnails;
  const { dataDir } = yield* Settings;
  // An episode's card shows the voice the quote comes from, played up to the quote.
  const quoted = episodeHead(job) ? yield* episodeThumbnailVoice(job) : undefined;
  const voice = quoted?.job ?? job;
  const path = yield* thumbnails.render(
    text,
    {
      messageId: Number(voice.message_id),
      audioIndex: Number(voice.audio_index),
      publishedAt: job.published_at,
      scene: episodeHead(job) ? yield* episodeNumber(job) : undefined,
      played: quoted?.at,
    },
    join(dataDir, "thumbnails", `${job.id}.png`),
  );
  const png = yield* attempt("Read rendered thumbnail", () => readFile(path));
  const client = yield* (yield* YouTube).load();
  yield* attempt("Apply generated YouTube thumbnail", (signal) =>
    client.setThumbnail(job, png, signal),
  );
  yield* runSql(
    "Save thumbnail confirmation",
    "UPDATE video_titles SET thumbnail_applied_quote=?, updated_at=? WHERE job_id=?",
    [text, DateTime.formatIso(yield* DateTime.now), job.id],
  );
  yield* Effect.logInfo(`Updated thumbnail for ${job.id}`);
});

const processTitle = Effect.fn("processTitle")(function* (
  item: TitleJob,
  job: Job,
  requireThumbnail = false,
) {
  const client = yield* (yield* YouTube).load();
  const now = yield* DateTime.now;
  if (item.video_id !== job.youtube_id) {
    yield* runSql(
      "Pause mismatched title job",
      "UPDATE video_titles SET status='review', error=? WHERE job_id=?",
      ["Uploaded video ID changed; reconcile the title job", job.id],
    );
    yield* (yield* Notifier).failed(`title-review:${job.id}`, {
      message: `Title ${job.id}: uploaded video ID changed; reconcile the title job`,
    });
    return;
  }
  if (yield* waitForComments(item, job, now)) return;
  const metadata = yield* currentTopic(item, job, now);
  if (!metadata) return;
  if (requireThumbnail && !metadata.thumbnailQuote)
    return yield* new AppError({ message: "Publication requires an approved thumbnail quote" });
  const title = topicTitle(metadata.topic);
  const outcome = yield* attempt("Apply YouTube title and tags", (signal) =>
    client.updateTitle(job, title, item.title, metadata.tags, signal),
  );
  if (outcome === "applied") yield* applyThumbnail(item, job, metadata.thumbnailQuote);
  yield* runSql(
    "Save title result",
    "UPDATE video_titles SET status=?, title=?, next_attempt=0, error=NULL, updated_at=? WHERE job_id=?",
    [outcome, title, DateTime.formatIso(yield* DateTime.now), job.id],
  );
  yield* Effect.logInfo(
    outcome === "applied"
      ? `Updated title for ${job.id}: ${title}`
      : `Preserved manually edited YouTube title for ${job.id}`,
  );
});

const processTitleWithRetry = Effect.fn("processTitleWithRetry")(function* (
  item: TitleJob,
  job: Job,
  requireThumbnail = false,
) {
  const notifier = yield* Notifier;
  yield* processTitle(item, job, requireThumbnail).pipe(
    Effect.tap(() => notifier.recovered(`title:${job.id}`, `Title ${job.id}: updated again`)),
    Effect.catch(
      Effect.fn(function* (error) {
        const failedAt = yield* DateTime.now;
        const delay = Math.min(
          24 * 3600_000,
          15 * 60_000 * 2 ** Math.min(Number(item.attempts), 7),
        );
        yield* runSql(
          "Save title error",
          `UPDATE video_titles SET attempts=attempts+1, next_attempt=?,
            error=?, updated_at=? WHERE job_id=?`,
          [
            DateTime.toEpochMillis(failedAt) + delay,
            error.message,
            DateTime.formatIso(failedAt),
            job.id,
          ],
        );
        yield* Effect.logWarning(`Title ${job.id}: ${error.message}; retry scheduled`);
        yield* notifier.failed(`title:${job.id}`, {
          message: `Title ${job.id}: generation or update keeps failing`,
          details: error.message,
          after: 3,
        });
      }),
    ),
  );
});

function publicationMetadataReady(item: TitleJob) {
  return (
    item.status === "applied" &&
    item.generation_version === BigInt(titleGenerationVersion) &&
    item.topic !== null &&
    item.title === topicTitle(item.topic) &&
    !!item.thumbnail_quote &&
    item.thumbnail_applied_quote === thumbnailText(item.thumbnail_quote)
  );
}

const requeuePublicationMetadata = Effect.fn("requeuePublicationMetadata")(function* (
  item: TitleJob,
  now: DateTime.Utc,
) {
  if (item.status !== "applied" && (!item.topic || item.thumbnail_quote)) return item;
  const generation = item.thumbnail_quote ? item.generation_version : 0n;
  const nextAttempt = item.status === "applied" ? 0n : item.next_attempt;
  yield* runSql(
    "Require complete publication metadata",
    `UPDATE video_titles SET status='pending', generation_version=?, next_attempt=?,
      updated_at=? WHERE job_id=? AND status IN ('pending','applied')`,
    [generation, nextAttempt, DateTime.formatIso(now), item.job_id],
  );
  return (yield* listTitles()).find((row) => row.job_id === item.job_id)!;
});

export const preparePublicationMetadata = Effect.fn("preparePublicationMetadata")(function* (
  job: Job,
) {
  if (!job.youtube_id)
    return yield* new AppError({ message: "Publication metadata requires an accepted video ID" });
  const now = yield* DateTime.now;
  const iso = DateTime.formatIso(now);
  yield* runSql(
    "Queue metadata for private upload",
    `INSERT INTO video_titles (job_id, video_id, created_at, updated_at, next_attempt)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    // An episode's metadata is ready before upload; a single voice waits for its captions.
    [
      job.id,
      job.youtube_id,
      iso,
      iso,
      DateTime.toEpochMillis(now) + (episodeHead(job) ? 0 : 15 * 60_000),
    ],
  );
  let item = (yield* listTitles()).find((item) => item.job_id === job.id)!;
  if (item.video_id !== job.youtube_id) {
    yield* runSql(
      "Pause mismatched publication metadata",
      "UPDATE jobs SET status='review', error=? WHERE id=?",
      ["Publication metadata belongs to a different video", job.id],
    );
    return false;
  }
  if (publicationMetadataReady(item)) return true;
  if (!episodeHead(job) && !(yield* Topics).enabled)
    return yield* new AppError({
      message: "Publication requires TOPICS_URL for title and thumbnail generation",
    });
  item = yield* requeuePublicationMetadata(item, now);
  if (item.status === "pending" && item.next_attempt <= BigInt(DateTime.toEpochMillis(now))) {
    yield* processTitleWithRetry(item, job, true);
    item = (yield* listTitles()).find((item) => item.job_id === job.id)!;
  }
  if (publicationMetadataReady(item)) return true;
  const review = item.status === "manual" || item.status === "review";
  yield* runSql(
    "Keep publication behind metadata barrier",
    "UPDATE jobs SET status=?, next_attempt=?, error=? WHERE id=?",
    [
      review ? "review" : "uploading",
      item.next_attempt,
      item.error ??
        (review
          ? "Review manually managed publication metadata"
          : "Waiting for title and thumbnail before publication"),
      job.id,
    ],
  );
  return false;
});

export const drainTitles = Effect.fn("drainTitles")(function* (limit: number, nowFlag = false) {
  const { enabled } = yield* Topics;
  const now = yield* DateTime.now;
  yield* queueTitles(now);
  // Without the topic service only episodes, titled from their own transcripts, are retitled.
  const jobs = (yield* listJobs()).filter(
    (job) => job.status === "uploaded" && (enabled || episodeHead(job)),
  );
  const pending = (yield* listTitles())
    .filter(
      (item) =>
        item.status === "pending" &&
        jobs.some((job) => job.id === item.job_id) &&
        (nowFlag || item.next_attempt <= BigInt(DateTime.toEpochMillis(now))),
    )
    .slice(0, limit);
  if (pending.length === 0) return;
  const client = yield* (yield* YouTube).load();
  yield* attempt("Verify title destination channel", (signal) => client.verifyChannel(signal));
  for (const item of pending) {
    const job = jobs.find((job) => job.id === item.job_id && job.status === "uploaded");
    if (!job) continue;
    yield* processTitleWithRetry(item, job);
  }
});
