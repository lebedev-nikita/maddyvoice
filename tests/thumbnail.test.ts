import { describe, expect, it } from "vite-plus/test";
import { thumbnailWave } from "../src/thumbnail.ts";

const heights = (html: string) =>
  [...html.matchAll(/height:(\d+)px/g)].map((match) => Number(match[1]));
const playedBars = (html: string) => html.match(/#40a7e3/g)?.length ?? 0;

describe("thumbnail waveform", () => {
  it("follows the voice's own Telegram waveform", () => {
    const loud = heights(thumbnailWave(Array(100).fill(31), { messageId: 1 }));
    const quiet = heights(thumbnailWave(Array(100).fill(0), { messageId: 1 }));
    expect(loud).toHaveLength(42);
    expect(new Set(loud)).toEqual(new Set([40]));
    expect(new Set(quiet)).toEqual(new Set([4]));
  });

  it("differs between voices", () => {
    const rising = Array.from({ length: 100 }, (_, index) => Math.floor(index / 3.3));
    expect(thumbnailWave(rising, { messageId: 1 })).not.toBe(
      thumbnailWave(rising.toReversed(), { messageId: 1 }),
    );
  });

  it("falls back to decorative bars stable per post", () => {
    expect(thumbnailWave([], { messageId: 5 })).toBe(thumbnailWave([], { messageId: 5 }));
    expect(heights(thumbnailWave([], { messageId: 5 }))).not.toEqual(
      heights(thumbnailWave([], { messageId: 6 })),
    );
  });

  it("plays the voice up to where the quote is said", () => {
    const wave = Array(100).fill(20);
    expect(playedBars(thumbnailWave(wave, { messageId: 1, played: 0.5 }))).toBe(21);
    // The card never looks unplayed or finished: 5% to 80% of the voice is played.
    expect(playedBars(thumbnailWave(wave, { messageId: 1, played: 0 }))).toBe(2);
    expect(playedBars(thumbnailWave(wave, { messageId: 1, played: 1 }))).toBe(34);
  });

  it("stops each voice at its own point when the quote's place is unknown", () => {
    const stops = [8019, 8020, 8021, 8022, 8025, 8032].map((messageId) =>
      playedBars(thumbnailWave([], { messageId })),
    );
    expect(stops.every((bars) => bars >= 8 && bars <= 34)).toBe(true);
    expect(new Set(stops).size).toBeGreaterThan(3);
    expect(playedBars(thumbnailWave([], { messageId: 8025 }))).toBe(stops[4]);
  });
});
