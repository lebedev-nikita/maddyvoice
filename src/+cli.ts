#!/usr/bin/env bun
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Cause, Console, DateTime, Effect, Layer, Option, Queue, Schedule, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { mkdir } from "node:fs/promises";
import { AppError, attempt, json, Settings } from "./core.ts";
import { getCursor, listJobs, Store, withWorkerLock } from "./database.ts";
import { formEpisodes } from "./episode-queue.ts";
import { previewEpisode } from "./episode-preview.ts";
import { EpisodeTitler } from "./episode-title.ts";
import { Media } from "./media.ts";
import { ModelProxy } from "./model.ts";
import { mergeAdditionsFile, NameAdditions } from "./name-additions.ts";
import { NameChecker } from "./names.ts";
import { Notifier, notifierLayer } from "./notify.ts";
import { manageService } from "./service.ts";
import { Telegram } from "./telegram.ts";
import {
  importHistory,
  importCatchup,
  drainQueue,
  previewPost,
  publishReadyQueue,
  resolveJob,
  retryJob,
  scanAndPublish,
  scanLive,
} from "./worker.ts";
import { authorizeYouTube, YouTube } from "./youtube.ts";
import { Topics } from "./topic.ts";
import { drainTitles, listTitles, regenerateTitles } from "./titles.ts";
import { Thumbnails } from "./thumbnail.ts";
import { ThumbnailQuotes } from "./thumbnail-quote.ts";
import { Transcriber, TranscriptStore } from "./transcription.ts";
import { VideoTagGenerator } from "./video-tags.ts";

// Episodes are transcribed, titled and described by the worker itself: transcripts and
// names found in posts stay in its BoxDB, and model calls go to the proxy (OPENAI_BASE_URL,
// OPENAI_API_KEY).
const episodeMetadataServices = Layer.mergeAll(
  Transcriber.layer.pipe(Layer.provide(NameChecker.layer), Layer.provide(TranscriptStore.database)),
  EpisodeTitler.layer,
  ThumbnailQuotes.layer,
  VideoTagGenerator.layer,
).pipe(Layer.provideMerge(NameAdditions.database), Layer.provide(ModelProxy.layer));
const services = Layer.mergeAll(
  Telegram.layer,
  Media.layer,
  YouTube.layer,
  Topics.layer,
  Thumbnails.layer,
  episodeMetadataServices,
).pipe(
  Layer.provideMerge(Store.layer),
  Layer.provideMerge(Settings.layer),
  Layer.provideMerge(BunServices.layer),
);
const app = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(services));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
const limit = Flag.Int("limit").pipe(Flag.withSchema(positive), Flag.withDefault(10));
const test = Flag.Boolean("test").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Upload privately for testing"),
);
const root = Command.make("maddyvoice").pipe(
  Command.withDescription("Archive Maddyson's new Telegram voice messages on YouTube"),
);

const run = Command.make(
  "run",
  { once: Flag.Boolean("once").pipe(Flag.withDefault(false)), limit, test },
  ({ once, limit, test }) =>
    app(
      Effect.gen(function* () {
        const notifier = yield* Notifier;
        yield* withWorkerLock(
          Effect.gen(function* () {
            const settings = yield* Settings;
            if (once) {
              yield* scanAndPublish(limit, test);
              yield* drainTitles(1);
              return;
            }
            yield* Effect.logInfo(
              `Watching https://t.me/${settings.channel} every ${settings.pollSeconds}s`,
            );
            // Telegram or YouTube can time out once; a cycle failing three times in a row
            // (15 minutes) is reported.
            const watched = <R>(name: string, cycle: Effect.Effect<void, AppError, R>) =>
              cycle.pipe(
                Effect.tap(() => notifier.recovered(name, `The ${name} cycle works again`)),
                Effect.catch((error) =>
                  Effect.logWarning(error.message).pipe(
                    Effect.andThen(
                      notifier.failed(name, {
                        message: `The ${name} cycle keeps failing`,
                        details: error.message,
                        after: 3,
                      }),
                    ),
                  ),
                ),
              );
            // One pending cycle is enough while a render or an upload is in progress.
            const publish = yield* Queue.sliding<void>(1);
            const ingest = Effect.gen(function* () {
              yield* scanLive();
              yield* formEpisodes(yield* DateTime.now);
              yield* Queue.offer(publish, undefined);
            });
            yield* Effect.all(
              [
                watched("Telegram scan", ingest).pipe(
                  Effect.repeat(Schedule.spaced(`${settings.pollSeconds} seconds`)),
                ),
                Queue.take(publish).pipe(
                  Effect.andThen(watched("publication", publishReadyQueue(limit, test))),
                  Effect.forever,
                ),
                watched("title", drainTitles(1)).pipe(Effect.repeat(Schedule.spaced("5 minutes"))),
              ],
              { concurrency: "unbounded", discard: true },
            );
          }),
        ).pipe(
          // Systemd restarts the worker; the report stays quiet for six hours across restarts.
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : notifier.failed("stopped", {
                  message: "The worker stopped with an error and restarts",
                  details: Cause.pretty(cause),
                }),
          ),
        );
      }).pipe(Effect.provide(once ? Layer.empty : notifierLayer)),
    ),
).pipe(
  Command.withDescription("Poll continuously and publish queued audio; --once performs one cycle"),
);

const scan = Command.make("scan", {}, () => app(withWorkerLock(scanLive()))).pipe(
  Command.withDescription("Check new posts and archive recordings locally without uploading"),
);

const history = Command.make(
  "history",
  {
    since: Flag.String("since").pipe(Flag.optional),
    until: Flag.String("until").pipe(Flag.optional),
    months: Flag.Int("months").pipe(Flag.withSchema(positive), Flag.withDefault(2)),
  },
  ({ since, until, months }) =>
    app(
      withWorkerLock(
        importHistory(Option.getOrUndefined(since), Option.getOrUndefined(until), months),
      ),
    ),
).pipe(
  Command.withDescription(
    "Queue historical recordings (default: last two calendar months); --until is inclusive, dates are UTC",
  ),
);

const upload = Command.make("upload", { limit, test }, ({ limit, test }) =>
  app(withWorkerLock(scanAndPublish(limit, test))),
).pipe(Command.withDescription("Refresh the feed and publish queued recordings in Telegram order"));

const catchup = Command.make(
  "catch-up",
  {
    days: Flag.Int("days").pipe(Flag.withSchema(positive), Flag.withDefault(14)),
    allow: Flag.Boolean("allow-out-of-order").pipe(Flag.withDefault(false)),
    limit,
  },
  ({ days, allow, limit }) =>
    app(
      withWorkerLock(
        Effect.gen(function* () {
          yield* importCatchup(days, allow);
          yield* drainQueue(limit);
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "Import a complete recent window and authorize only those missing jobs behind the publication frontier",
  ),
);

const titles = Command.make(
  "titles",
  {
    limit,
    now: Flag.Boolean("now").pipe(Flag.withDefault(false)),
    regenerate: Flag.Boolean("regenerate").pipe(Flag.withDefault(false)),
  },
  ({ limit, now, regenerate }) =>
    app(
      withWorkerLock(
        Effect.gen(function* () {
          if (regenerate) yield* regenerateTitles();
          yield* drainTitles(limit, now);
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "Update published video metadata; --now respects the one-hour wait and daily quota",
  ),
);

const preview = Command.make(
  "preview",
  { message: Argument.Int("message-id").pipe(Argument.withSchema(positive)) },
  ({ message }) => app(previewPost(message)),
).pipe(
  Command.withDescription(
    "Render a real Telegram post to a local MP4 without publishing or changing the queue",
  ),
);

// An episode preview reads no queue and publishes nothing; it needs the transcription key
// and the model proxy, which decides whether common words are names and writes the title,
// instead of the database and YouTube. It hints only the names in assets/names.json.
const episodeServices = Layer.mergeAll(
  Telegram.layer,
  Media.layer,
  Transcriber.layer.pipe(
    Layer.provide(NameChecker.layer),
    Layer.provide(TranscriptStore.files),
    Layer.provide(NameAdditions.none),
  ),
  EpisodeTitler.layer,
).pipe(
  Layer.provide(ModelProxy.layer),
  Layer.provideMerge(Settings.layer),
  Layer.provideMerge(BunServices.layer),
);
const episodePreview = Command.make(
  "preview-episode",
  { message: Argument.Int("message-id").pipe(Argument.withSchema(positive)) },
  ({ message }) => previewEpisode(message).pipe(Effect.provide(episodeServices)),
).pipe(
  Command.withDescription(
    "Render the episode containing a voice to a local MP4 and print its title, chapters and transcripts",
  ),
);

const namesExport = Command.make("export", {}, () =>
  app(
    NameAdditions.use((additions) => additions.list()).pipe(
      Effect.map(json),
      Effect.flatMap(Console.log),
    ),
  ),
).pipe(
  Command.withDescription(
    "Print the names found in posts and not yet in assets/names.json, most mentioned first",
  ),
);

const namesMerge = Command.make("merge", { file: Argument.String("export-file") }, ({ file }) =>
  mergeAdditionsFile(file).pipe(
    Effect.flatMap((added) => Console.log(`Added ${added.length} name(s) to assets/names.json`)),
  ),
).pipe(
  Command.withDescription(
    "Append the names of a `names export` file to assets/names.json, skipping known and rejected ones",
  ),
);

const namesReject = Command.make(
  "reject",
  { names: Argument.String("name").pipe(Argument.atLeast(1)) },
  ({ names }) => app(NameAdditions.use((additions) => additions.reject(names))),
).pipe(Command.withDescription("Drop names from the additions and never add them again"));

const names = Command.make("names").pipe(
  Command.withDescription("Names that Maddyson's text posts add to the names dictionary"),
  Command.withSubcommands([namesExport, namesMerge, namesReject]),
);

const status = Command.make("status", {}, () =>
  app(
    Effect.gen(function* () {
      const jobs = yield* listJobs();
      const cursor = yield* getCursor();
      const config = yield* Settings;
      const titles = yield* listTitles();
      const counts: Record<string, number> = {};
      for (const job of jobs) counts[job.status] = (counts[job.status] ?? 0) + 1;
      yield* Console.log(
        json({
          channel: config.channel,
          liveCursor: cursor ?? null,
          counts,
          titles: titles.map(
            ({
              job_id,
              status,
              topic,
              title,
              tags,
              thumbnail_quote,
              thumbnail_applied_quote,
              generation_version,
              attempts,
              next_attempt,
              error,
            }) => ({
              job_id,
              status,
              topic,
              title,
              tags,
              thumbnail_quote,
              thumbnail_applied_quote,
              generation_version,
              attempts,
              next_attempt,
              error,
            }),
          ),
          jobs: jobs.map(
            ({
              id,
              status,
              origin,
              source_url,
              published_at,
              attempts,
              next_attempt,
              error,
              youtube_id,
              publication_privacy,
              catchup_batch,
              episode_id,
            }) => ({
              id,
              status,
              origin,
              source_url,
              published_at,
              attempts,
              next_attempt,
              error,
              youtube_id,
              publication_privacy,
              catchup_batch,
              episode_id,
            }),
          ),
        }),
      );
    }),
  ),
).pipe(Command.withDescription("Show the live boundary, queue, failures, and published video IDs"));

const youtubeAuth = Command.make(
  "youtube",
  { client: Flag.String("client"), channel: Flag.String("channel") },
  ({ client, channel }) =>
    app(
      Effect.gen(function* () {
        const config = yield* Settings;
        yield* attempt("Create authorization directory", () =>
          mkdir(config.dataDir, { recursive: true, mode: 0o700 }),
        );
        const result = yield* authorizeYouTube(client, channel);
        yield* Console.log(`Connected ${result.title}: https://youtube.com/channel/${result.id}`);
      }),
    ),
).pipe(
  Command.withDescription(
    "Authorize a Google Desktop OAuth client for the dedicated YouTube channel",
  ),
);
const auth = Command.make("auth").pipe(Command.withSubcommands([youtubeAuth]));

const resolve = Command.make(
  "resolve",
  { job: Argument.String("job-id"), video: Flag.String("video") },
  ({ job, video }) => app(withWorkerLock(resolveJob(job, video))),
).pipe(Command.withDescription("Reconcile a completed upload after checking YouTube Studio"));

const retry = Command.make(
  "retry",
  {
    job: Argument.String("job-id"),
    allowNew: Flag.Boolean("allow-new-upload").pipe(Flag.withDefault(false)),
  },
  ({ job: key, allowNew }) => app(withWorkerLock(retryJob(key, allowNew))),
).pipe(
  Command.withDescription(
    "Retry a failed job; ambiguous expired sessions require explicit reconciliation",
  ),
);

const service = Command.make(
  "service",
  {
    action: Argument.Literals("action", ["install", "start", "stop", "status", "uninstall"]),
  },
  ({ action }) => app(manageService(action)),
).pipe(Command.withDescription("Install or manage the macOS background worker"));

root.pipe(
  Command.withSubcommands([
    run,
    scan,
    history,
    catchup,
    upload,
    titles,
    preview,
    episodePreview,
    status,
    names,
    auth,
    resolve,
    retry,
    service,
  ]),
  Command.run({ version: "0.1.0" }),
  Effect.provide(BunServices.layer),
  BunRuntime.runMain,
);
