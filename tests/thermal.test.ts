import { execFileSync, spawn } from "node:child_process";
import { describe, expect, it } from "vite-plus/test";
import { Effect } from "effect";
import { AppError } from "../src/core.ts";
import { Thermal } from "../src/thermal.ts";

const limits = { pause: 70, resume: 65, interval: "1 millis" } as const;

/** Replays `readings`, then repeats the last one; records signals until the scope closes. */
const regulate = (readings: number[]) =>
  Effect.gen(function* () {
    const signals: string[] = [];
    let index = 0;
    const read = Effect.sync(() => readings[Math.min(index++, readings.length - 1)]!);
    const thermal = Thermal.make(limits, read, (_, name) => Effect.sync(() => signals.push(name)));
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* thermal.guard(1);
        while (index < readings.length + 1) yield* Effect.sleep("1 millis");
      }),
    );
    return signals;
  });

const state = (pid: number) =>
  execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });

describe("thermal guard", () => {
  it("pauses at the pause temperature and resumes only once cooled", async () => {
    const signals = await Effect.runPromise(regulate([60, 70, 68, 66, 65, 69, 72]));
    expect(signals).toEqual(["SIGSTOP", "SIGCONT", "SIGSTOP", "SIGCONT"]);
  });

  it("leaves a running process alone when the scope closes", async () => {
    const signals = await Effect.runPromise(regulate([60, 72, 64]));
    expect(signals).toEqual(["SIGSTOP", "SIGCONT"]);
  });

  it("keeps the last state when the sensor fails", async () => {
    const signals: string[] = [];
    let calls = 0;
    const read = Effect.suspend(() =>
      ++calls === 2 ? Effect.fail(new AppError({ message: "sensor" })) : Effect.succeed(75),
    );
    const thermal = Thermal.make(limits, read, (_, name) => Effect.sync(() => signals.push(name)));
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* thermal.guard(1);
          while (calls < 4) yield* Effect.sleep("1 millis");
        }),
      ),
    );
    expect(signals).toEqual(["SIGSTOP", "SIGCONT"]);
  });

  it("stops and continues a real process", async () => {
    const child = spawn("sleep", ["30"]);
    const pid = child.pid!;
    let celsius = 75;
    const thermal = Thermal.make(
      limits,
      Effect.sync(() => celsius),
      (target, name) => Effect.sync(() => void process.kill(target, name)),
    );
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* thermal.guard(pid);
            yield* Effect.sleep("50 millis");
            expect(state(pid)).toMatch(/^T/);
            celsius = 60;
            yield* Effect.sleep("50 millis");
            expect(state(pid)).not.toMatch(/^T/);
            celsius = 80;
            yield* Effect.sleep("50 millis");
            expect(state(pid)).toMatch(/^T/);
          }),
        ),
      );
      expect(state(pid)).not.toMatch(/^T/);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
