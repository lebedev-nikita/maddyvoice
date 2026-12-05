import { createWriteStream, openAsBlob } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Clock, Duration, Effect, Redacted, Schedule, Schema } from "effect";
import { AppError, attempt } from "./core.ts";
import type { EncodeJob, Encoder, Execute } from "./encoder.ts";

export type BoatOptions = {
  readonly key: Redacted.Redacted<string>;
  /** Saved snapshot with FFmpeg and FFprobe at `tools`, checked by deploy/boat-ffmpeg.sh. */
  readonly snapshot: string;
  /** Runs `tar` on this machine. */
  readonly execute: Execute;
  readonly api?: string;
  readonly fetch?: typeof fetch;
  /** The sandbox user's home, where the job is unpacked. */
  readonly home?: string;
  readonly tools?: { readonly ffmpeg: string; readonly ffprobe: string };
  readonly poll?: Duration.Input;
  /** Longest wait for a job, from the sandbox's creation. */
  readonly timeout?: Duration.Input;
};

const Created = Schema.Struct({ sandbox: Schema.Struct({ id: Schema.String }) });
const Sandbox = Schema.Struct({
  sandbox: Schema.Struct({
    state: Schema.String,
    error: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
const Link = Schema.Struct({ url: Schema.String });
const Started = Schema.Struct({ processId: Schema.Number });
const Status = Schema.Struct({
  status: Schema.Literals(["running", "exited", "lost"]),
  exitCode: Schema.NullOr(Schema.Number),
  oomKilled: Schema.optional(Schema.Boolean),
  stderr: Schema.String,
});
const ErrorBody = Schema.Struct({
  code: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});

const usable = new Set(["ready", "idle", "running"]);
const failed = new Set(["error", "cancelled", "archiving", "archived"]);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Encodes each job on a fresh `default` Boat sandbox without the account's secrets: packs the
 * job directory, runs its steps there and downloads its outputs. The sandbox is deleted
 * afterwards, also on failure or interruption; its auto-stop ends it if the deletion fails.
 */
export function boatEncoder(options: BoatOptions): Encoder["Service"] {
  const api = (options.api ?? "https://boat.dev/api/v1").replace(/\/$/, "");
  const fetcher = options.fetch ?? fetch;
  const home = options.home ?? "/home/user";
  const tools = options.tools ?? {
    ffmpeg: "/usr/bin/ffmpeg",
    ffprobe: "/usr/bin/ffprobe",
  };
  const poll = options.poll ?? "3 seconds";
  const timeout = Duration.fromInputUnsafe(options.timeout ?? "90 minutes");
  const ttlSeconds = Math.ceil(Duration.toSeconds(timeout)) + 30 * 60;

  const call = <S extends Schema.Top & { readonly DecodingServices: never }>(
    schema: S,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    attempt(`Boat ${method} ${path.replace(/bx_\w+/, "sandbox")}`, async (signal) => {
      const response = await fetcher(`${api}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${Redacted.value(options.key)}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      });
      const text = await response.text();
      const json: unknown = text ? JSON.parse(text) : {};
      if (!response.ok) {
        const error = Schema.decodeUnknownOption(ErrorBody)(json);
        const detail = error._tag === "Some" ? [error.value.code, error.value.message] : [];
        throw new Error([`HTTP ${response.status}`, ...detail].filter(Boolean).join(" "));
      }
      return Schema.decodeUnknownSync(schema)(json) as S["Type"];
    });
  // A poll may meet a brief API or network failure; the job itself keeps running.
  const read = <A>(effect: Effect.Effect<A, AppError>) =>
    effect.pipe(Effect.retry(Schedule.spaced("5 seconds").pipe(Schedule.upTo({ times: 4 }))));

  const transfer = (path: string, method: "upload" | "download", id: string) =>
    call(Link, "POST", `/sandboxes/${id}/files/${method}-url`, { path: `${home}/${path}` });

  const awaitReady = Effect.fnUntraced(function* (id: string) {
    while (true) {
      const { sandbox } = yield* read(call(Sandbox, "GET", `/sandboxes/${id}`));
      if (usable.has(sandbox.state)) return;
      if (failed.has(sandbox.state))
        return yield* new AppError({
          message: `Boat sandbox is ${sandbox.state}${sandbox.error ? `: ${sandbox.error}` : ""}`,
        });
      yield* Effect.sleep(poll);
    }
  });

  const awaitExit = Effect.fnUntraced(function* (id: string, processId: number) {
    while (true) {
      yield* Effect.sleep(poll);
      const status = yield* read(
        call(Status, "GET", `/sandboxes/${id}/commands/${processId}?tailBytes=2000`),
      );
      if (status.status === "running") continue;
      if (status.status === "exited" && status.exitCode === 0) return;
      const reason =
        status.status === "lost"
          ? "the sandbox lost the job"
          : status.oomKilled
            ? "out of memory"
            : `exit ${status.exitCode}`;
      return yield* new AppError({
        message: `Boat job failed (${reason}): ${status.stderr.slice(-2000)}`,
      });
    }
  });

  const script = (job: EncodeJob) =>
    [
      "set -eu",
      "rm -rf job && mkdir job && tar -xf job.tar -C job && rm job.tar",
      "cd job",
      ...job.steps.map(
        (step) =>
          [tools[step.tool], ...step.args].map(quote).join(" ") +
          (step.stdout === undefined ? "" : ` > ${quote(step.stdout)}`),
      ),
    ].join("\n");

  const release = (id: string) =>
    call(Schema.Unknown, "DELETE", `/sandboxes/${id}`, undefined, {
      "x-ascii-confirm-delete": id,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Cannot delete Boat sandbox ${id}; its auto-stop ends it: ${error.message}`,
        ),
      ),
    );

  const run = Effect.fn("Boat.run")(
    function* (job: EncodeJob) {
      const archive = `${job.directory}.tar`;
      yield* Effect.acquireRelease(
        options.execute("tar", ["-cf", archive, "-C", job.directory, "."]),
        () => Effect.promise(() => rm(archive, { force: true })),
      );
      const started = yield* Clock.currentTimeMillis;
      const { sandbox } = yield* Effect.acquireRelease(
        call(Created, "POST", "/sandboxes", {
          from: options.snapshot,
          type: "default",
          noEnv: true,
          ttlSeconds,
          name: "maddyvoice-render",
        }),
        ({ sandbox }) => release(sandbox.id),
      );
      yield* Effect.logInfo(`Rendering on Boat sandbox ${sandbox.id}`);
      yield* awaitReady(sandbox.id);
      const upload = yield* transfer("job.tar", "upload", sandbox.id);
      yield* attempt("Upload job to Boat", async (signal) => {
        const response = await fetcher(upload.url, {
          method: "PUT",
          body: await openAsBlob(archive),
          signal: AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      });
      const { processId } = yield* call(Started, "POST", `/sandboxes/${sandbox.id}/commands`, {
        command: "bash -s",
        stdin: script(job),
        cwd: home,
        detached: true,
      });
      yield* awaitExit(sandbox.id, processId);
      for (const output of job.outputs) {
        const download = yield* transfer(`job/${output}`, "download", sandbox.id);
        const path = join(job.directory, output);
        yield* attempt(`Download ${output} from Boat`, async (signal) => {
          const response = await fetcher(download.url, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(15 * 60_000)]),
          });
          if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw new Error(`HTTP ${response.status}`);
          }
          await mkdir(dirname(path), { recursive: true });
          const partial = `${path}.part`;
          await pipeline(
            Readable.from(response.body),
            createWriteStream(partial, { mode: 0o600 }),
            {
              signal,
            },
          );
          await rename(partial, path);
        });
      }
      const seconds = Math.round(((yield* Clock.currentTimeMillis) - started) / 1000);
      yield* Effect.logInfo(`Boat sandbox ${sandbox.id} rendered in ${seconds} s`);
    },
    Effect.scoped,
    (effect) =>
      Effect.timeoutOrElse(effect, {
        duration: timeout,
        orElse: () => Effect.fail(new AppError({ message: "Boat job timed out" })),
      }),
  );
  return { run };
}
