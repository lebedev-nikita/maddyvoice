import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { Effect, Redacted, Schedule } from "effect";
import { boatEncoder } from "../src/boat.ts";
import { AppError } from "../src/core.ts";
import { Encoder, type EncodeJob } from "../src/encoder.ts";

type Call = { method: string; path: string; body: Record<string, unknown> };

const origin = "https://boat.test";
const reply = (value: object) => Response.json({ ok: true, ...value });

/**
 * A Boat API whose sandbox is the directory `home` on this machine: commands run there with
 * bash, and signed file URLs read and write its files.
 */
const fakeBoat = (home: string) => {
  const calls: Call[] = [];
  const processes: { exitCode: number | null; stderr: string }[] = [];
  const link = ({ body }: Call) => reply({ url: `${origin}/files${String(body.path)}` });
  const routes: Record<string, (call: Call) => Response> = {
    "POST /api/sandboxes": () => reply({ sandbox: { id: "bx_test2345", state: "provisioning" } }),
    "GET /api/sandboxes/ID": () => reply({ sandbox: { state: "ready", error: null } }),
    "POST /api/sandboxes/ID/files/upload-url": link,
    "POST /api/sandboxes/ID/files/download-url": link,
    "POST /api/sandboxes/ID/commands": ({ body }) => {
      const state = { exitCode: null as number | null, stderr: "" };
      processes.push(state);
      const child = spawn("bash", ["-s"], { cwd: String(body.cwd) });
      child.stderr.on("data", (chunk: Buffer) => (state.stderr += chunk.toString()));
      child.on("exit", (code) => (state.exitCode = code ?? 1));
      child.stdin.end(String(body.stdin));
      return reply({ processId: processes.length });
    },
    "GET /api/sandboxes/ID/commands/N": ({ path }) => {
      const state = processes[Number(path.split("/").at(-1)) - 1]!;
      const status = state.exitCode === null ? "running" : "exited";
      return reply({ status, exitCode: state.exitCode, stderr: state.stderr });
    },
    "DELETE /api/sandboxes/ID": () => reply({ operation: {} }),
  };
  const file = async (request: Request, path: string) => {
    expect(path.startsWith(`${home}/`)).toBe(true);
    if (request.method === "GET") return new Response(await readFile(path));
    await writeFile(path, Buffer.from(await request.arrayBuffer()));
    return new Response(null, { status: 200 });
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname: path } = new URL(request.url);
    if (path.startsWith("/files/")) return file(request, path.slice("/files".length));
    const json = request.headers.get("content-type") === "application/json";
    const call = { method: request.method, path, body: json ? await request.json() : {} };
    calls.push(call);
    if (request.headers.get("authorization") !== "Bearer key")
      return Response.json({ ok: false, code: "unauthorized" }, { status: 401 });
    const route = routes[`${call.method} ${path.replace(/bx_\w+/, "ID").replace(/\/\d+$/, "/N")}`];
    return route?.(call) ?? Response.json({ ok: false, code: "not_found" }, { status: 404 });
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
};

const execute = (binary: string, args: readonly string[], cwd?: string) =>
  Effect.try({
    try: () => execFileSync(binary, [...args], { cwd, encoding: "utf8" }),
    catch: (cause) => new AppError({ message: String(cause) }),
  });

let directory: string;
let home: string;
let boat: ReturnType<typeof fakeBoat>;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "maddyvoice-boat-job-"));
  home = await mkdtemp(join(tmpdir(), "maddyvoice-boat-home-"));
  await writeFile(join(directory, "input's.txt"), "voice\n");
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

const encoder = () => {
  boat = fakeBoat(home);
  return boatEncoder({
    key: Redacted.make("key"),
    snapshot: "maddyvoice-ffmpeg",
    execute,
    api: `${origin}/api`,
    fetch: boat.fetch,
    home,
    tools: { ffmpeg: "cp", ffprobe: "cat" },
    poll: "10 millis",
  });
};

// `cp` stands in for FFmpeg and `cat` for FFprobe.
const job = (): EncodeJob => ({
  directory,
  steps: [
    { tool: "ffmpeg", args: ["input's.txt", "video.mp4"] },
    { tool: "ffprobe", args: ["video.mp4"], stdout: "duration.json" },
  ],
  outputs: ["video.mp4", "duration.json"],
});

describe("Boat encoder", () => {
  it("runs the steps on a secret-free sandbox from the snapshot, downloads the outputs and deletes it", async () => {
    await Effect.runPromise(encoder().run(job()));
    expect(await readFile(join(directory, "video.mp4"), "utf8")).toBe("voice\n");
    expect(await readFile(join(directory, "duration.json"), "utf8")).toBe("voice\n");
    const created = boat.calls.find((call) => call.path === "/api/sandboxes");
    expect(created?.body).toMatchObject({
      from: "maddyvoice-ffmpeg",
      noEnv: true,
      type: "default",
    });
    expect(boat.calls.at(-1)).toMatchObject({
      method: "DELETE",
      path: "/api/sandboxes/bx_test2345",
    });
  });

  it("fails with the job's error output and still deletes the sandbox", async () => {
    const failing = { ...job(), steps: [{ tool: "ffmpeg" as const, args: ["missing.txt", "x"] }] };
    const error = await Effect.runPromise(Effect.flip(encoder().run(failing)));
    expect(error.message).toMatch(/Boat job failed \(exit 1\).*missing\.txt/s);
    expect(boat.calls.at(-1)?.method).toBe("DELETE");
  });

  it("names the API error", async () => {
    boat = fakeBoat(home);
    const unauthorized = boatEncoder({
      key: Redacted.make("wrong"),
      snapshot: "maddyvoice-ffmpeg",
      execute,
      api: `${origin}/api`,
      fetch: boat.fetch,
    });
    const error = await Effect.runPromise(Effect.flip(unauthorized.run(job())));
    expect(error.message).toBe("Boat POST /sandboxes: HTTP 401 unauthorized");
  });
});

describe("encoder fallback", () => {
  const counting = (failures: number) => {
    let runs = 0;
    const service = Encoder.of({
      run: () =>
        Effect.suspend(() =>
          ++runs <= failures ? Effect.fail(new AppError({ message: "unavailable" })) : Effect.void,
        ),
    });
    return { service, runs: () => runs };
  };
  const delays = Schedule.spaced("1 millis").pipe(Schedule.upTo({ times: 2 }));

  it("retries Boat twice before rendering locally", async () => {
    const remote = counting(Infinity);
    const local = counting(0);
    await Effect.runPromise(Encoder.withFallback(remote.service, local.service, delays).run(job()));
    expect([remote.runs(), local.runs()]).toEqual([3, 1]);
  });

  it("keeps Boat's result after a retry", async () => {
    const remote = counting(2);
    const local = counting(0);
    await Effect.runPromise(Encoder.withFallback(remote.service, local.service, delays).run(job()));
    expect([remote.runs(), local.runs()]).toEqual([3, 0]);
  });
});
