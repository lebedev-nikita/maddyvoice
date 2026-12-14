import { DateTime, Effect, Schema } from "effect";
import { AppError, attempt, Settings } from "./core.ts";
import { listJobs, Store, type Job } from "./database.ts";
import { episodeGapMs } from "./episode.ts";
import { episodeAround, postContext } from "./episode-preview.ts";
import {
  chapterLines,
  EpisodeTitler,
  priorVoiceContextLimit,
  type TitleContextItem,
} from "./episode-title.ts";
import { Media } from "./media.ts";
import { NameAdditions } from "./name-additions.ts";
import { quotePosition, ThumbnailQuotes } from "./thumbnail-quote.ts";
import { Transcriber } from "./transcription.ts";
import { VideoTagGenerator } from "./video-tags.ts";
import { readRecording } from "./voice-archive.ts";
import type { EpisodeDescription } from "./youtube.ts";

/** Bump to regenerate the saved title, chapters, quote and tags of unpublished episodes. */
const episodeGenerationVersion = 3;

/** The first recording of an episode carries its upload and stands for it in the queue. */
export const episodeHead = (job: Job) => job.episode_id === job.id;
export const episodeMember = (job: Job) => job.episode_id !== null && job.episode_id !== job.id;

/** Recordings after this message id are published in episodes; none before the cutover. */
export const episodeCutover = Effect.fn("episodeCutover")(function* () {
  const { db } = yield* Store;
  const { channel } = yield* Settings;
  const row = yield* attempt("Read episode cutover", () =>
    db.query`SELECT episodes_after FROM sources WHERE channel=${channel}`.get(),
  );
  if (row === undefined) return undefined;
  return (
    Schema.decodeUnknownSync(Schema.Struct({ episodes_after: Schema.NullOr(Schema.BigInt) }))(row)
      .episodes_after ?? undefined
  );
});

export const inEpisodes = (job: Job, cutover: bigint | undefined) =>
  cutover !== undefined && job.message_id > cutover;

/** A recording whose upload has begun stays a publication of its own. */
export const uploadStarted = (job: Job) => job.upload_session !== null || job.youtube_id !== null;

/**
 * Join waiting recordings into episodes once six hours of silence follow them. Recordings
 * keep feed order; consecutive episodes are numbered so each takes the next scene. A
 * recording already being uploaded (a catch-up or a resolved video) is never absorbed: it
 * ends the run before it and is published alone.
 */
export const formEpisodes = Effect.fn("formEpisodes")(function* (now: DateTime.Utc) {
  const cutover = yield* episodeCutover();
  if (cutover === undefined) return;
  const waiting = (yield* listJobs()).filter(
    (job) => inEpisodes(job, cutover) && job.episode_id === null && job.status !== "uploaded",
  );
  const groups: Job[][] = [];
  let current: Job[] = [];
  let last = -Infinity;
  for (const job of waiting) {
    const time = Date.parse(job.published_at);
    if (uploadStarted(job) || time - last >= episodeGapMs) {
      if (current.length) groups.push(current);
      current = [];
    }
    if (uploadStarted(job)) {
      last = -Infinity;
      continue;
    }
    current.push(job);
    last = time;
  }
  // The newest run stays open while later voices may still join it.
  if (current.length && DateTime.toEpochMillis(now) - last >= episodeGapMs) groups.push(current);
  const { db } = yield* Store;
  const iso = DateTime.formatIso(now);
  for (const group of groups) {
    const head = group[0]!;
    yield* attempt("Form an episode", async () => {
      await using tx = await db.begin();
      const row = await tx.query`SELECT COALESCE(MAX(number), 0) + 1 AS number FROM episodes`.get();
      const { number } = Schema.decodeUnknownSync(Schema.Struct({ number: Schema.BigInt }))(row);
      await tx.query`INSERT INTO episodes(id, number, created_at, updated_at)
        VALUES (${head.id}, ${number}, ${iso}, ${iso})`.run();
      for (const job of group)
        await tx.query`UPDATE jobs SET episode_id=${head.id}, updated_at=${iso}
          WHERE id=${job.id} AND episode_id IS NULL`.run();
      await tx.commit();
    });
    yield* Effect.logInfo(
      `Episode ${head.id}: ${group.length} recording(s) until ${group.at(-1)!.id}`,
    );
  }
});

const episodeMembers = Effect.fn("episodeMembers")(function* (head: Job) {
  return (yield* listJobs()).filter((job) => job.episode_id === head.id);
});

const Episode = Schema.Struct({
  number: Schema.BigInt,
  duration: Schema.NullOr(Schema.Number),
  topic: Schema.NullOr(Schema.String),
  thumbnail_quote: Schema.NullOr(Schema.String),
  tags: Schema.NullOr(Schema.fromJsonString(Schema.Array(Schema.String))),
  generation_version: Schema.BigInt,
  thumbnail_voice: Schema.NullOr(Schema.String),
  thumbnail_at: Schema.NullOr(Schema.Number),
});

const readEpisode = Effect.fn("readEpisode")(function* (head: Job) {
  const { db } = yield* Store;
  const row = yield* attempt("Read episode", () =>
    db.query`SELECT number, duration, topic, thumbnail_quote, tags, generation_version,
      thumbnail_voice, thumbnail_at FROM episodes WHERE id=${head.id}`.get(),
  );
  if (row === undefined)
    return yield* new AppError({ message: `Episode ${head.id} is not formed` });
  return yield* attempt("Validate episode", async () => Schema.decodeUnknownSync(Episode)(row));
});

/** The episode's number, which picks its scene for the video and the thumbnail. */
export const episodeNumber = Effect.fn("episodeNumber")(function* (head: Job) {
  return Number((yield* readEpisode(head)).number);
});

/**
 * The recording whose words the thumbnail quotes and how far into it they are said, or
 * undefined when unknown.
 */
export const episodeThumbnailVoice = Effect.fn("episodeThumbnailVoice")(function* (head: Job) {
  const { thumbnail_voice: id, thumbnail_at: at } = yield* readEpisode(head);
  const job = (yield* episodeMembers(head)).find((member) => member.id === id);
  return job && at !== null ? { job, at } : undefined;
});

/** Render every recording of the episode into the head's video and record where each starts. */
export const renderEpisodeVideo = Effect.fn("renderEpisodeVideo")(function* (head: Job) {
  const media = yield* Media;
  const members = yield* episodeMembers(head);
  const recordings = yield* Effect.forEach(members, (job) => readRecording(job, true));
  const rendered = yield* media.renderEpisode(recordings, yield* episodeNumber(head), head.id);
  const { db } = yield* Store;
  const iso = DateTime.formatIso(yield* DateTime.now);
  yield* attempt("Save rendered episode", async () => {
    await using tx = await db.begin();
    await tx.query`UPDATE jobs SET status='ready', video_path=${rendered.path},
      video_sha256=${rendered.sha256}, video_size=${rendered.size}, updated_at=${iso}
      WHERE id=${head.id}`.run();
    await tx.query`UPDATE episodes SET duration=${rendered.duration}, updated_at=${iso}
      WHERE id=${head.id}`.run();
    for (const [index, job] of members.entries())
      await tx.query`UPDATE jobs SET episode_offset=${rendered.starts[index]!}
        WHERE id=${job.id}`.run();
    await tx.commit();
  });
  return rendered;
});

/**
 * Transcribe the episode and generate its title, chapters, thumbnail quote and tags once;
 * later calls read them back. Rendering must come first: chapters start where the
 * recordings do. Names in the author's posts around the episode are added to the names
 * dictionary first, so the recogniser is hinted with them.
 */
export const episodeMetadata = Effect.fn("episodeMetadata")(function* (head: Job) {
  const saved = yield* readEpisode(head);
  let members = yield* episodeMembers(head);
  if (members.some((job) => job.episode_offset === null))
    return yield* new AppError({ message: `Render episode ${head.id} before titling it` });
  const complete =
    !!saved.topic && !!saved.thumbnail_quote && members.every((job) => job.chapter !== null);
  // Once the upload has begun, its title and chapters are on YouTube: keep them.
  const frozen = complete && uploadStarted(members[0]!);
  if (!frozen && (!complete || saved.generation_version !== BigInt(episodeGenerationVersion))) {
    const transcriber = yield* Transcriber;
    const titler = yield* EpisodeTitler;
    const recordings = yield* Effect.forEach(members, (job) => readRecording(job));
    const { notes, nearby } = yield* episodeAround(Number(head.message_id), recordings);
    yield* (yield* NameAdditions).learn(notes);
    const transcripts = yield* Effect.forEach(recordings, ({ post, audioIndex, archive }) =>
      transcriber.transcribe(post, audioIndex, nearby, archive?.audio),
    );
    const priorJobs = (yield* listJobs())
      .filter(
        (job) =>
          job.episode_id !== head.id &&
          (job.message_id < head.message_id ||
            (job.message_id === head.message_id && job.audio_index < head.audio_index)),
      )
      .slice(-priorVoiceContextLimit);
    const priorVoices: TitleContextItem[] = [];
    for (const job of priorJobs) {
      const text = yield* transcriber.readSaved(Number(job.message_id), Number(job.audio_index));
      if (text?.trim())
        priorVoices.push({ kind: "voice", publishedAt: job.published_at, text: text.trim() });
    }
    const context = [...priorVoices, ...postContext(notes, recordings)];
    const voices = members.map((job, index) => ({
      start: job.episode_offset!,
      publishedAt: job.published_at,
      transcript: transcripts[index]!,
    }));
    const { topic, title, chapters } = yield* titler.title(voices, context);
    const speech = transcripts.join("\n\n");
    const thumbnailQuote = yield* (yield* ThumbnailQuotes).generate(speech);
    const quoted = quotePosition(transcripts, thumbnailQuote);
    const tags = yield* (yield* VideoTagGenerator).generate(speech, { title, people: [] });
    const { db } = yield* Store;
    const iso = DateTime.formatIso(yield* DateTime.now);
    yield* attempt("Save episode metadata", async () => {
      await using tx = await db.begin();
      await tx.query`UPDATE episodes SET topic=${topic}, thumbnail_quote=${thumbnailQuote},
        tags=${JSON.stringify(tags)}, generation_version=${episodeGenerationVersion},
        thumbnail_voice=${quoted ? members[quoted.voice]!.id : null},
        thumbnail_at=${quoted?.at ?? null}, updated_at=${iso} WHERE id=${head.id}`.run();
      for (const [index, job] of members.entries())
        await tx.query`UPDATE jobs SET chapter=${chapters[index]!.title} WHERE id=${job.id}`.run();
      await tx.commit();
    });
    yield* Effect.logInfo(`Episode ${head.id}: ${title}`);
    members = yield* episodeMembers(head);
    return { topic, thumbnailQuote, tags, members, duration: saved.duration ?? Infinity };
  }
  return {
    topic: saved.topic!,
    thumbnailQuote: saved.thumbnail_quote!,
    tags: saved.tags ?? [],
    members,
    duration: saved.duration ?? Infinity,
  };
});

/** The video's description: chapters and the original messages. */
export const episodeDescription = (
  title: string,
  members: readonly Job[],
  duration: number,
): EpisodeDescription => ({
  title,
  chapters: chapterLines(
    members.map((job) => ({ start: job.episode_offset ?? 0, title: job.chapter ?? "" })),
    duration,
  ),
  recordings: members,
});

/**
 * Make the next generation of the metadata of every episode not yet uploaded; an upload
 * already carries its title and chapters.
 */
export const regenerateEpisodes = Effect.fn("regenerateEpisodes")(function* () {
  const { db } = yield* Store;
  yield* attempt("Queue episode metadata regeneration", () =>
    db.execute(
      `UPDATE episodes SET generation_version=0 WHERE id IN (SELECT id FROM jobs
        WHERE status!='uploaded' AND upload_session IS NULL AND youtube_id IS NULL)`,
    ),
  );
});
