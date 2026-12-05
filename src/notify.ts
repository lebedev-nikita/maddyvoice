import { Clock, Config, Context, Effect, Layer, Option, Redacted, Schema, Semaphore } from "effect";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactUrls, safeMessage, Settings } from "./core.ts";

export interface Alert {
  readonly message: string;
  readonly details?: string;
  readonly level?: "error" | "warning";
  /** Consecutive failures under the same key before the first report. */
  readonly after?: number;
  /** A reported failure stays quiet this long, across restarts too. */
  readonly quietHours?: number;
}

/**
 * Reports failures a person should act on to the owner's notification service
 * (`NOTIFY_URL`, `NOTIFY_KEY`). Reporting never fails and never blocks the caller for
 * more than the request timeout. Without both settings, and by default, it is silent.
 */
export const Notifier = Context.Reference<{
  /** A failure under `key`; reported once it repeats `after` times in a row. */
  failed(key: string, alert: Alert): Effect.Effect<void>;
  /** The failure under `key` is over; announced only if it was reported. */
  recovered(key: string, message: string): Effect.Effect<void>;
}>("maddyvoice/Notifier", {
  defaultValue: () => ({ failed: () => Effect.void, recovered: () => Effect.void }),
});

const SentAt = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number));
const keepDays = 7;

export const notifierLayer = Layer.effect(
  Notifier,
  Effect.gen(function* () {
    const url = yield* Config.String("NOTIFY_URL").pipe(Config.option);
    const key = yield* Config.Redacted("NOTIFY_KEY").pipe(Config.option);
    if (Option.isNone(url) || Option.isNone(key)) return Notifier.defaultValue();
    const endpoint = `${url.value.replace(/\/$/, "")}/notify`;
    const authorization = `Bearer ${Redacted.value(key.value)}`;
    // When each key was last reported, so that a restart loop does not repeat it.
    const file = join((yield* Settings).dataDir, "notifications.json");
    const sent = new Map(
      Object.entries(
        Option.getOrElse(
          Schema.decodeUnknownOption(SentAt)(
            yield* Effect.promise(() => readFile(file, "utf8").catch(() => "{}")),
          ),
          () => ({}),
        ),
      ),
    );
    const streaks = new Map<string, number>();
    const reported = new Set<string>();
    const lock = yield* Semaphore.make(1);

    const save = Effect.fnUntraced(function* (now: number) {
      for (const [name, at] of sent) if (now - at > keepDays * 86_400_000) sent.delete(name);
      yield* Effect.tryPromise(() =>
        writeFile(file, JSON.stringify(Object.fromEntries(sent)), { mode: 0o600 }),
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`Save notification state: ${safeMessage(error.cause)}`),
        ),
      );
    });

    const send = (message: string, level: "error" | "warning" | "info", details?: string) =>
      Effect.tryPromise(async (signal) => {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { Authorization: authorization, "Content-Type": "application/json" },
          body: JSON.stringify({
            message: redactUrls(message).slice(0, 500),
            level,
            details: details && redactUrls(details).slice(0, 3000),
          }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        });
        await response.body?.cancel();
        if (response.status !== 204) throw new Error(`HTTP ${response.status}`);
      }).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning(`Notification failed: ${safeMessage(error.cause)}`).pipe(
            Effect.as(false),
          ),
        ),
      );

    const failed = Effect.fn("Notifier.failed")(function* (name: string, alert: Alert) {
      const streak = (streaks.get(name) ?? 0) + 1;
      streaks.set(name, streak);
      if (streak < (alert.after ?? 1)) return;
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const last = sent.get(name);
          reported.add(name);
          if (last !== undefined && now - last < (alert.quietHours ?? 6) * 3_600_000) return;
          if (!(yield* send(alert.message, alert.level ?? "error", alert.details))) return;
          sent.set(name, now);
          yield* save(now);
        }),
      );
    });

    const recovered = Effect.fn("Notifier.recovered")(function* (name: string, message: string) {
      streaks.delete(name);
      if (!reported.delete(name)) return;
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          sent.delete(name);
          yield* save(yield* Clock.currentTimeMillis);
          yield* send(message, "info");
        }),
      );
    });

    return { failed, recovered };
  }),
);
