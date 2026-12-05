import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Config, Context, Effect, Layer, Schedule } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { boatEncoder } from "./boat.ts";
import { collectOutput } from "./commands.ts";
import { AppError, attempt, safeMessage, Settings } from "./core.ts";
import { Thermal } from "./thermal.ts";

/** One FFmpeg or FFprobe call; its paths are relative to the job's directory. */
export type EncodeStep = {
  readonly tool: "ffmpeg" | "ffprobe";
  readonly args: readonly string[];
  /** File of the job directory that receives the call's standard output. */
  readonly stdout?: string;
};

/**
 * The steps run in order in `directory`, which holds their inputs; afterwards the directory
 * holds every file named in `outputs`, paths relative to it. Steps write nothing else that
 * the caller reads.
 */
export type EncodeJob = {
  readonly directory: string;
  readonly steps: readonly EncodeStep[];
  readonly outputs: readonly string[];
};

/** Runs a program in `cwd` and returns its standard output; fails unless it exits 0. */
export type Execute = (
  binary: string,
  args: readonly string[],
  cwd?: string,
) => Effect.Effect<string, AppError>;

/** Runs programs under the thermal guard, which pauses them while the CPU is too hot. */
export const processRunner = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  thermal: Thermal["Service"],
): Execute =>
  Effect.fn("execute")(function* (binary: string, args: readonly string[], cwd?: string) {
    const handle = yield* spawner
      .spawn(ChildProcess.make(binary, [...args], { cwd }))
      .pipe(Effect.mapError(() => new AppError({ message: `Cannot start ${binary}` })));
    // Registered after the spawn, so on exit or interruption the guard stops and lets a
    // paused process continue before it is killed.
    yield* thermal.guard(handle.pid);
    const [stdout, stderr, code] = yield* collectOutput(handle).pipe(
      Effect.mapError(
        (cause) => new AppError({ message: `${binary} process failed: ${safeMessage(cause)}` }),
      ),
    );
    if (Number(code) !== 0) {
      return yield* new AppError({ message: `${binary} exited ${code}: ${stderr.slice(-2000)}` });
    }
    return stdout;
  }, Effect.scoped);

/** Runs FFmpeg jobs: on this machine, or on a Boat sandbox with this machine as fallback. */
export class Encoder extends Context.Service<
  Encoder,
  { run(job: EncodeJob): Effect.Effect<void, AppError> }
>()("maddyvoice/Encoder") {
  /** Runs jobs with the configured FFmpeg and FFprobe under the thermal guard. */
  static readonly makeLocal = Effect.gen(function* () {
    const config = yield* Settings;
    const execute = processRunner(yield* ChildProcessSpawner.ChildProcessSpawner, yield* Thermal);
    return Encoder.of({
      run: Effect.fn("Encoder.local")(function* (job: EncodeJob) {
        for (const step of job.steps) {
          const binary = step.tool === "ffmpeg" ? config.ffmpeg : config.ffprobe;
          const stdout = yield* execute(binary, step.args, job.directory);
          if (step.stdout !== undefined) {
            const path = join(job.directory, step.stdout);
            yield* attempt("Write step output", () => writeFile(path, stdout));
          }
        }
      }),
    });
  });

  /**
   * Tries `remote` once and, after each failure, again after `delays`; once they are spent,
   * runs the job on `local`.
   */
  static withFallback(
    remote: Encoder["Service"],
    local: Encoder["Service"],
    delays: Schedule.Schedule<unknown>,
  ): Encoder["Service"] {
    return Encoder.of({
      run: (job) =>
        remote.run(job).pipe(
          Effect.tapError((error) => Effect.logWarning(`Boat render failed: ${error.message}`)),
          Effect.retry(delays),
          Effect.catch(() =>
            Effect.logWarning("Boat is unavailable; rendering on this machine").pipe(
              Effect.andThen(local.run(job)),
            ),
          ),
        ),
    });
  }

  /**
   * `RENDERER=local` (the default) encodes here; `RENDERER=boat` encodes on a Boat sandbox
   * started from `BOAT_SNAPSHOT` with `BOAT_API_KEY`, retries twice, one and two minutes
   * apart, then encodes here.
   */
  static readonly layer = Layer.effect(
    Encoder,
    Effect.gen(function* () {
      const local = yield* Encoder.makeLocal;
      const renderer = yield* Config.Literals(["local", "boat"], "RENDERER").pipe(
        Config.withDefault("local" as const),
      );
      if (renderer === "local") return local;
      const remote = boatEncoder({
        key: yield* Config.Redacted("BOAT_API_KEY"),
        snapshot: yield* Config.String("BOAT_SNAPSHOT").pipe(
          Config.withDefault("maddyvoice-ffmpeg"),
        ),
        execute: processRunner(yield* ChildProcessSpawner.ChildProcessSpawner, Thermal.unguarded),
      });
      return Encoder.withFallback(
        remote,
        local,
        Schedule.exponential("1 minute").pipe(Schedule.upTo({ times: 2 })),
      );
    }),
  );
}
