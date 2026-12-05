import { afterEach, describe, expect, it } from "vite-plus/test";
import { ConfigProvider, Effect, Layer } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "../src/core.ts";
import { Notifier, notifierLayer } from "../src/notify.ts";

const temporary: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.close();
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
});

interface Received {
  readonly authorization: string | null;
  readonly body: { message: string; level: string; details?: string };
}

async function setup(status = 204) {
  const dataDir = await mkdtemp(join(tmpdir(), "maddyvoice-notify-"));
  temporary.push(dataDir);
  const received: Received[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk));
    request.on("end", () => {
      received.push({
        authorization: request.headers.authorization ?? null,
        body: JSON.parse(body) as Received["body"],
      });
      response.writeHead(status).end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  servers.push(server);
  const settings = Layer.succeed(Settings, { dataDir } as Settings["Service"]);
  const config = ConfigProvider.layer(
    ConfigProvider.fromUnknown({ NOTIFY_URL: `http://127.0.0.1:${port}/`, NOTIFY_KEY: "k" }),
  );
  const run = <A>(effect: Effect.Effect<A>) =>
    Effect.runPromise(
      effect.pipe(Effect.provide(notifierLayer.pipe(Layer.provide([settings, config])))),
    );
  return { received, run };
}

describe("Notifier", () => {
  it("reports a repeated failure once, then its recovery", async () => {
    const { received, run } = await setup();
    await run(
      Effect.gen(function* () {
        const notifier = yield* Notifier;
        const alert = {
          message: "Cycle keeps failing",
          details: "at https://x.test/s?t=1",
          after: 3,
        };
        yield* notifier.failed("cycle", alert);
        yield* notifier.failed("cycle", alert);
        expect(received).toHaveLength(0);
        yield* notifier.failed("cycle", alert);
        yield* notifier.failed("cycle", alert);
        expect(received).toHaveLength(1);
        yield* notifier.recovered("cycle", "Cycle works again");
        yield* notifier.recovered("cycle", "Cycle works again");
        yield* notifier.recovered("other", "Never reported");
      }),
    );
    expect(received.map(({ body }) => [body.level, body.message])).toEqual([
      ["error", "Cycle keeps failing"],
      ["info", "Cycle works again"],
    ]);
    expect(received[0]!.authorization).toBe("Bearer k");
    expect(received[0]!.body.details).toBe("at [URL]");
  });

  it("stays quiet across a restart and retries a report that was not delivered", async () => {
    const { received, run } = await setup();
    const stopped = Effect.flatMap(Notifier, (notifier) =>
      notifier.failed("stopped", { message: "Stopped" }),
    );
    await run(stopped);
    await run(stopped);
    expect(received).toHaveLength(1);

    const failing = await setup(502);
    await failing.run(stopped);
    await failing.run(stopped);
    expect(failing.received).toHaveLength(2);
  });

  it("is silent without a key", async () => {
    await Effect.runPromise(
      Effect.flatMap(Notifier, (notifier) => notifier.failed("cycle", { message: "x" })),
    );
  });
});
