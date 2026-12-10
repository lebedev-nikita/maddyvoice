import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { DateTime, Effect, Schema } from "effect";
import { AppError, attempt, Settings } from "./core.ts";
import { Store, type Job } from "./database.ts";
import type { Recording } from "./episode.ts";
import { downloadMedia } from "./media.ts";
import { PostSchema, Telegram, type Post } from "./telegram.ts";

const Snapshot = Schema.fromJsonString(PostSchema);
const Pending = Schema.Array(Schema.Struct({ snapshot: Snapshot, next_attempt: Schema.BigInt }));
const audioLimit = 512 * 1024 * 1024;
const imageLimit = 50 * 1024 * 1024;
const retryMs = 5 * 60_000;

const archiveDir = (config: Settings["Service"], id: number) =>
  join(config.dataDir, "voices", config.channel, String(id));
const audioFile = (root: string, index: number) => join(root, `voice-${index}.ogg`);
const imageFile = (root: string, index: number) => join(root, `photo-${index}`);

async function saved(path: string): Promise<boolean> {
  const info = await stat(path, { throwIfNoEntry: false });
  return info?.isFile() === true && info.size > 0;
}

async function saveMedia(url: string, path: string, maxBytes: number, signal: AbortSignal) {
  if (await saved(path)) return;
  const staging = `${path}.part`;
  try {
    await downloadMedia(
      url,
      staging,
      maxBytes,
      AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    );
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}

// The queue and its snapshots commit together, so downloads can resume after a restart.
// Each voice is saved independently. A failed download leaves later voices free to proceed.
export const archiveLiveVoices = Effect.fn("archiveLiveVoices")(function* () {
  const config = yield* Settings;
  const { db } = yield* Store;
  const telegram = yield* Telegram;
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const pending = yield* attempt("Read pending voice archives", async () =>
    Schema.decodeUnknownSync(Pending)(
      await db.query`SELECT snapshot, next_attempt FROM live_posts
      WHERE channel=${config.channel} AND next_attempt <= ${now} ORDER BY next_attempt, message_id`,
    ),
  );
  yield* Effect.forEach(
    pending,
    ({ snapshot, next_attempt }) =>
      Effect.gen(function* () {
        const root = archiveDir(config, snapshot.id);
        yield* attempt("Create voice archive directory", () =>
          mkdir(root, { recursive: true, mode: 0o700 }),
        );
        // A fresh preview can provide a new CDN URL after a failed download. The stored URL is
        // still worth trying if the post has since disappeared.
        const fresh =
          next_attempt === 0n
            ? undefined
            : yield* telegram.page(snapshot.id + 1).pipe(
                Effect.map((page) =>
                  page.posts.find((post) => post.id === snapshot.id && !post.forwarded),
                ),
                Effect.orElseSucceed(() => undefined),
              );
        let failed = false;
        for (const [index, url] of snapshot.audio.entries()) {
          const result = yield* attempt(
            `Archive Telegram voice #${snapshot.id}/${index}`,
            (signal) =>
              saveMedia(fresh?.audio[index] ?? url, audioFile(root, index), audioLimit, signal),
          ).pipe(Effect.result);
          if (result._tag === "Failure") {
            failed = true;
            yield* Effect.logWarning(result.failure.message);
          }
        }
        const retry = failed ? DateTime.toEpochMillis(yield* DateTime.now) + retryMs : null;
        if (!failed) {
          for (const [index, url] of snapshot.images.entries()) {
            yield* attempt(`Archive Telegram photo #${snapshot.id}/${index}`, (signal) =>
              saveMedia(url, imageFile(root, index), imageLimit, signal),
            ).pipe(Effect.catch((error) => Effect.logWarning(error.message)));
          }
        }
        yield* attempt("Update voice archive state", () =>
          db.query`UPDATE live_posts SET next_attempt=${retry}
      WHERE channel=${config.channel} AND message_id=${snapshot.id}`.run(),
        );
        if (!failed)
          yield* Effect.logInfo(
            `Archived Telegram post #${snapshot.id}: ${snapshot.audio.length} voice(s)`,
          );
      }),
    { concurrency: 4, discard: true },
  );
});

const readArchive = Effect.fn("readArchive")(function* (messageId: number, audioIndex: number) {
  const config = yield* Settings;
  const { db } = yield* Store;
  const root = archiveDir(config, messageId);
  const audio = audioFile(root, audioIndex);
  if (!(yield* attempt("Check archived voice", () => saved(audio)))) return;
  const row = yield* attempt("Read voice snapshot", () =>
    db.query`SELECT snapshot FROM live_posts
      WHERE channel=${config.channel} AND message_id=${messageId}`.get(),
  );
  if (row === undefined) return;
  const { snapshot } = yield* attempt("Decode voice snapshot", async () =>
    Schema.decodeUnknownSync(Schema.Struct({ snapshot: Snapshot }))(row),
  );
  const images = yield* attempt("Read archived photos", async () => {
    const paths = snapshot.images.map((_, index) => imageFile(root, index));
    const present = await Promise.all(paths.map(saved));
    return paths.filter((_, index) => present[index]);
  });
  return { post: snapshot, audioIndex, archive: { audio, images } };
});

const refreshReactions = Effect.fn("refreshReactions")(function* (job: Job, snapshot: Post) {
  const telegram = yield* Telegram;
  const page = yield* telegram.page(snapshot.id + 1);
  const current = page.posts.find((post) => post.id === snapshot.id);
  if (!current) return { ...snapshot, images: [] };
  if (current.forwarded) return yield* forwarded(job);
  if (!snapshot.card || !current.card) return snapshot;
  const { reactions, views, edited } = current.card;
  return { ...snapshot, card: { ...snapshot.card, reactions, views, edited } };
});

export const readRecording = Effect.fn("readRecording")(function* (
  job: Job,
  refreshCard = false,
): Effect.fn.Return<Recording, AppError, Settings | Store | Telegram> {
  const messageId = Number(job.message_id);
  const audioIndex = Number(job.audio_index);
  const archived = yield* readArchive(messageId, audioIndex);
  if (archived) {
    if (!refreshCard) return archived;
    return { ...archived, post: yield* refreshReactions(job, archived.post) };
  }
  const telegram = yield* Telegram;
  const post = yield* telegram.post(messageId);
  if (post.forwarded) return yield* forwarded(job);
  return { post, audioIndex };
});

const forwarded = (job: Job) =>
  new AppError({
    message: `Recording ${job.id} is now marked as forwarded; refusing to publish it as an original`,
  });
