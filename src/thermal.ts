import { readFile } from "node:fs/promises";
import { Clock, Config, Context, Duration, Effect, Layer, type Scope } from "effect";
import { AppError, attempt } from "./core.ts";

export type ThermalLimits = {
  /** CPU temperature in °C at which a guarded process is stopped. */
  readonly pause: number;
  /** CPU temperature in °C at which a stopped process continues. */
  readonly resume: number;
  readonly interval: Duration.Input;
};

type Signal = "SIGSTOP" | "SIGCONT";

/**
 * Keeps the uncooled Pi from overheating during renders: a guarded process is stopped
 * while the CPU is too hot and continues once it has cooled, so its output is unchanged
 * and only takes longer.
 */
export class Thermal extends Context.Service<
  Thermal,
  {
    /**
     * Regulate `pid` until the scope closes; closing it lets a stopped process continue,
     * so close the scope before the process is killed.
     */
    guard(pid: number): Effect.Effect<void, never, Scope.Scope>;
  }
>()("maddyvoice/Thermal") {
  static make(
    limits: ThermalLimits,
    read: Effect.Effect<number, AppError>,
    signal: (pid: number, signal: Signal) => Effect.Effect<void, AppError>,
  ) {
    const guard = Effect.fnUntraced(function* (pid: number) {
      let pausedAt: number | undefined;
      yield* Effect.addFinalizer(() =>
        pausedAt === undefined ? Effect.void : Effect.ignore(signal(pid, "SIGCONT")),
      );
      const check = Effect.gen(function* () {
        const celsius = yield* read;
        const label = `${celsius.toFixed(1)} °C`;
        if (pausedAt === undefined && celsius >= limits.pause) {
          yield* signal(pid, "SIGSTOP");
          pausedAt = yield* Clock.currentTimeMillis;
          yield* Effect.logInfo(`CPU at ${label}: render paused`);
        } else if (pausedAt !== undefined && celsius <= limits.resume) {
          yield* signal(pid, "SIGCONT");
          const seconds = Math.round(((yield* Clock.currentTimeMillis) - pausedAt) / 1000);
          pausedAt = undefined;
          yield* Effect.logInfo(`CPU at ${label}: render resumed after ${seconds} s`);
        }
      }).pipe(Effect.catch((error) => Effect.logWarning(`Thermal guard: ${error.message}`)));
      yield* Effect.forkScoped(
        check.pipe(Effect.andThen(Effect.sleep(limits.interval)), Effect.forever),
      );
    });
    return Thermal.of({ guard });
  }

  /** Does nothing: for machines without a CPU temperature sensor. */
  static readonly unguarded = Thermal.of({ guard: () => Effect.void });

  static readonly layer = Layer.effect(
    Thermal,
    Effect.gen(function* () {
      const sensor = yield* Config.String("CPU_TEMPERATURE_PATH").pipe(
        Config.withDefault("/sys/class/thermal/thermal_zone0/temp"),
      );
      const pause = yield* Config.Number("RENDER_PAUSE_CELSIUS").pipe(Config.withDefault(70));
      const resume = yield* Config.Number("RENDER_RESUME_CELSIUS").pipe(Config.withDefault(65));
      if (!(resume < pause) || resume < 30 || pause > 85)
        return yield* new AppError({
          message: "Need 30 <= RENDER_RESUME_CELSIUS < RENDER_PAUSE_CELSIUS <= 85",
        });
      const read = attempt("Read CPU temperature", async () => {
        const celsius = Number((await readFile(sensor, "utf8")).trim()) / 1000;
        if (!Number.isFinite(celsius)) throw new Error("Sensor returned no temperature");
        return celsius;
      });
      const available = yield* read.pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!available) {
        yield* Effect.logWarning("No CPU temperature sensor; renders run without a thermal guard");
        return Thermal.unguarded;
      }
      return Thermal.make({ pause, resume, interval: "1 second" }, read, (pid, name) =>
        Effect.try({
          try: () => void process.kill(pid, name),
          catch: (cause) =>
            new AppError({ message: `Cannot send ${name}: ${(cause as Error).message}` }),
        }),
      );
    }),
  );
}
