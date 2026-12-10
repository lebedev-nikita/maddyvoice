import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { defaultChromium, Settings } from "../src/core.ts";
import { Media } from "../src/media.ts";
import { Thumbnails } from "../src/thumbnail.ts";

const exec = promisify(execFile);
const directory = await mkdtemp(join(tmpdir(), "maddyvoice-media-smoke-"));
const originalFetch = globalThis.fetch;
const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
const duration = 4;
try {
  const audio = join(directory, "audio.wav");
  const red = join(directory, "red.png");
  const blue = join(directory, "blue.png");
  const lime = join(directory, "lime.png");
  await exec(ffmpeg, [
    "-nostdin",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:duration=${duration}`,
    "-af",
    "volume=0:enable='not(between(t,0.35,0.65))'",
    audio,
  ]);
  for (const [color, path] of [
    ["red", red],
    ["blue", blue],
    ["0x00ff00", lime],
  ] as const) {
    await exec(ffmpeg, [
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=${color}:size=640x480`,
      "-frames:v",
      "1",
      path,
    ]);
  }
  const emoji = "https://cdn.jsdelivr.net/npm/emoji-datasource-apple@16.0.0/img/apple/64/1f525.png";
  const bytes = new Map([
    ["https://cdn4.telesco.pe/audio", await readFile(audio)],
    ["https://cdn4.cdn-telegram.org/red", await readFile(red)],
    ["https://cdn4.cdn-telegram.org/blue", await readFile(blue)],
    ["https://cdn4.telesco.pe/avatar", await readFile(red)],
    [emoji, await readFile(blue)],
    // The thumbnail reads the channel title and photo from the channel's public page.
    [
      "https://t.me/maddysontg",
      Buffer.from(
        '<img class="tgme_page_photo_image" src="https://cdn4.telesco.pe/file/photo.jpg">' +
          '<div class="tgme_page_title"><span>&quot;Maddyson&quot; развлекательный телеграм канал&#33;</span></div>',
      ),
    ],
    ["https://cdn4.telesco.pe/file/photo.jpg", await readFile(lime)],
    // It draws the voice's own waveform, read from the post on the public feed: at full level
    // throughout, every bar is full height.
    [
      "https://t.me/s/maddysontg?before=3",
      Buffer.from(
        '<div class="tgme_widget_message" data-post="maddysontg/2">' +
          '<div class="tgme_widget_message_voice_player"><audio class="tgme_widget_message_voice" ' +
          `src="https://cdn4.telesco.pe/audio" data-waveform="${Array(100).fill(31).join(",")}"></audio></div>` +
          '<a class="tgme_widget_message_date"><time datetime="2026-10-26T01:02:03+00:00">01:02</time></a></div>',
      ),
    ],
  ]);
  const fakeFetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      // Chromium's DevTools endpoint stays real.
      if (url.startsWith("http://127.0.0.1:")) return originalFetch(input, init);
      const data = bytes.get(url);
      assert(data, `Unexpected request ${url}`);
      const type = url.startsWith("https://t.me/") ? "text/html" : "image/png";
      return new Response(data, { headers: { "content-type": type } });
    },
    { preconnect: originalFetch.preconnect },
  );
  globalThis.fetch = fakeFetch;
  const settings = Layer.succeed(
    Settings,
    Settings.of({
      channel: "maddysontg",
      dataDir: directory,
      pollSeconds: 300,
      privacy: "private",
      ffmpeg,
      ffprobe: "ffprobe",
      chromium: process.env.CHROMIUM_PATH ?? defaultChromium(),
      expectedChannel: "",
    }),
  );
  const media = Media.layer.pipe(Layer.provide(settings), Layer.provide(BunServices.layer));
  const card = {
    author: "Канал",
    avatar: "https://cdn4.telesco.pe/avatar",
    views: "12.3K",
    edited: false,
    reactions: [
      {
        emoji: "🔥",
        image: "//telegram.org/img/emoji/40/F09F94A5.png",
        count: "1.2K",
        paid: false,
      },
      { emoji: "", image: "", count: "5", paid: true },
    ],
    waveforms: [Array.from({ length: 100 }, (_, index) => (index * 7) % 32)],
  };
  const render = (post: Parameters<Media["Service"]["render"]>[0], key: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* Media).render(post, 0, key);
      }).pipe(Effect.provide(media)),
    );
  const output = await render(
    {
      id: 1,
      date: "2026-10-26T01:02:03.000Z",
      text: "Короткий текст",
      forwarded: false,
      url: "https://t.me/maddysontg/1",
      audio: ["https://cdn4.telesco.pe/audio"],
      images: ["https://cdn4.cdn-telegram.org/red", "https://cdn4.cdn-telegram.org/blue"],
      card,
    },
    "slideshow",
  );
  for (const [time, dominant] of [
    ["0.3", 0],
    ["2.5", 2],
    ["3.9", 2],
  ] as const) {
    const { stdout } = await exec(
      ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-ss",
        time,
        "-i",
        output.path,
        "-frames:v",
        "1",
        "-vf",
        "crop=1:1:400:540,format=rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
    );
    assert(
      (stdout[dominant] ?? 0) > 150,
      `Wrong slide color at ${time}s: ${[...stdout].join(",")}`,
    );
  }
  const { stdout } = await exec("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,width,height,duration,r_frame_rate:format=duration",
    "-of",
    "json",
    output.path,
  ]);
  const probe = JSON.parse(stdout) as {
    format: { duration: string };
    streams: {
      codec_name: string;
      width?: number;
      height?: number;
      duration: string;
      r_frame_rate: string;
    }[];
  };
  assert(
    probe.streams.some(
      (stream) =>
        stream.codec_name === "h264" &&
        stream.width === 1920 &&
        stream.height === 1080 &&
        stream.r_frame_rate === "30/1",
    ),
  );
  assert(probe.streams.some((stream) => stream.codec_name === "aac"));
  assert(probe.streams.every((stream) => Math.abs(Number(stream.duration) - duration) < 0.1));
  assert(Math.abs(Number(probe.format.duration) - duration) < 0.1);
  const pixels = async (time: number, crop: string, path = output.path) => {
    const result = await exec(
      ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-ss",
        String(time),
        "-i",
        path,
        "-frames:v",
        "1",
        "-vf",
        `format=rgb24,crop=${crop}`,
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
    );
    return result.stdout;
  };
  const edge = await pixels(0.3, "1:1:10:540");
  assert(edge[0]! > 150, "Image must fill the frame without side bars");
  const logo = await pixels(0.3, "1:1:88:990");
  assert(
    logo.every((channel) => channel > 180),
    "YouTube branding must be visible",
  );
  // The card sits right of x=896; count its white bubble and blue (played) waveform pixels.
  const cardPixels = async (time: number) => {
    const frame = await pixels(time, "988:1040:896:20");
    let white = 0;
    let blue = 0;
    for (let offset = 0; offset < frame.length; offset += 3) {
      const [r = 0, g = 0, b = 0] = frame.subarray(offset, offset + 3);
      if (Math.min(r, g, b) > 245) white++;
      if (Math.hypot(r - 64, g - 167, b - 227) < 30) blue++;
    }
    return { white, blue };
  };
  const early = await cardPixels(0.2);
  const late = await cardPixels(3.8);
  assert(early.white > 100_000, `Post card must be visible: ${early.white} white pixels`);
  assert(
    late.blue > early.blue + 5_000,
    `Waveform progress must advance: ${early.blue} -> ${late.blue} blue pixels`,
  );
  const long = await render(
    {
      id: 2,
      date: "2026-10-26T01:02:03.000Z",
      text: Array.from({ length: 12 }, () => "Очень длинный абзац текста. ".repeat(20)).join(
        "\n\n",
      ),
      forwarded: false,
      url: "https://t.me/maddysontg/2",
      audio: ["https://cdn4.telesco.pe/audio"],
      images: [],
      card,
    },
    "long",
  );
  const background = await exec(
    ffmpeg,
    [
      "-nostdin",
      "-v",
      "error",
      "-ss",
      "1",
      "-i",
      long.path,
      "-frames:v",
      "1",
      "-vf",
      "format=rgb24,crop=1:1:400:300",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
  );
  const [r, g, b] = background.stdout;
  assert(
    !(r! > 150 && g! < 80 && b! < 80) && !(b! > 150 && r! < 80 && g! < 80),
    "A post without photos must use a rotating background",
  );
  // Three voices in one video share the scene picked by the video's number (5, unlike any
  // voice's id); a voice with its own photo still shows it.
  const voice = (id: number, images: string[] = []) => ({
    id,
    date: "2026-10-26T01:02:03.000Z",
    text: "",
    forwarded: false,
    url: `https://t.me/maddysontg/${id}`,
    audio: ["https://cdn4.telesco.pe/audio"],
    images,
    card,
  });
  const episode = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* Media).renderEpisode(
        [
          {
            post: { ...voice(13), audio: ["https://cdn4.telesco.pe/deleted"] },
            audioIndex: 0,
            archive: { audio, images: [] },
          },
          {
            post: voice(14, ["https://cdn4.cdn-telegram.org/deleted"]),
            audioIndex: 0,
            archive: { audio, images: [red] },
          },
          { post: voice(15), audioIndex: 0 },
        ],
        5,
        "episode",
      );
    }).pipe(Effect.provide(media)),
  );
  assert.deepEqual(
    episode.starts.map((start) => Math.round(start * 10) / 10),
    [0, duration, 2 * duration],
  );
  assert(Math.abs(episode.duration - 3 * duration) < 0.2, `Episode lasts ${episode.duration}s`);
  const scenes = (await readdir(join(import.meta.dir, "../assets/backgrounds")))
    .filter((name) => name.endsWith(".jpg"))
    .sort();
  const expected = await pixels(
    0,
    "1:1:400:540",
    join(import.meta.dir, "../assets/backgrounds", scenes[5]!),
  );
  for (const time of [1, 9]) {
    const actual = await pixels(time, "1:1:400:540", episode.path);
    assert(
      [...expected].every((channel, index) => Math.abs(channel - actual[index]!) < 16),
      `Every voice must share the episode's scene: ${[...actual].join(",")} at ${time}s, expected ${[...expected].join(",")}`,
    );
  }
  const own = await pixels(5, "1:1:400:540", episode.path);
  assert(
    own[0]! > 150 && own[2]! < 80,
    `A voice's own photo must fill the frame: ${[...own].join(",")}`,
  );
  const thumbnail = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* Thumbnails).render(
        "Большой рассказ",
        { messageId: 2, publishedAt: "2026-10-26T01:02:03.000Z", played: 0.5 },
        join(directory, "thumbnails", "quote.png"),
      );
    }).pipe(
      Effect.provide(
        Thumbnails.layer.pipe(Layer.provide(settings), Layer.provide(BunServices.layer)),
      ),
    ),
  );
  const image = await readFile(thumbnail);
  assert(image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
  assert.equal(image.readUInt32BE(16), 1280);
  assert.equal(image.readUInt32BE(20), 720);
  // Right padding of the white post card, the scene behind the portrait's hair, then the
  // card's left column, where the channel photo sits beside the author's name.
  const thumbnailPixels = await Promise.all(
    ["crop=1:1:1215:360", "crop=1:1:20:20", "crop=60:640:700:40", "crop=500:110:700:200"].map(
      (crop) =>
        exec(
          ffmpeg,
          [
            "-nostdin",
            "-v",
            "error",
            "-i",
            thumbnail,
            "-vf",
            `format=rgb24,${crop}`,
            "-f",
            "rawvideo",
            "pipe:1",
          ],
          { encoding: "buffer" },
        ).then(({ stdout }) => [...stdout]),
    ),
  );
  assert(
    thumbnailPixels[0]!.every((channel) => channel > 245),
    "The thumbnail quote sits on a white card",
  );
  assert(
    !thumbnailPixels[1]!.every((channel) => channel > 230),
    "The thumbnail shows the video scene",
  );
  const column = thumbnailPixels[2]!;
  const photoPixels = Array.from({ length: column.length / 3 }, (_, index) =>
    column.slice(index * 3, index * 3 + 3),
  ).filter(([red, green, blue]) => red! < 40 && green! > 215 && blue! < 40).length;
  assert(photoPixels > 800, `The thumbnail card shows the channel photo: ${photoPixels} pixels`);
  // The play button and the played half of full-height bars; quiet bars would leave only the
  // button's 3,200 pixels.
  const waveRow = thumbnailPixels[3]!;
  const played = Array.from({ length: waveRow.length / 3 }, (_, index) =>
    waveRow.slice(index * 3, index * 3 + 3),
  ).filter(
    ([red, green, blue]) =>
      Math.abs(red! - 64) < 16 && Math.abs(green! - 167) < 16 && Math.abs(blue! - 227) < 16,
  ).length;
  assert(played > 6000, `The thumbnail plays the voice's own waveform: ${played} pixels`);
  console.log(
    "Media smoke passed: full-frame slides, branding, post card with waveform progress, background for long posts, three-voice episode in one scene, H.264 1080p30 + AAC, full duration, quote thumbnail with the channel photo and the voice's waveform",
  );
} finally {
  globalThis.fetch = originalFetch;
  await rm(directory, { recursive: true, force: true });
}
