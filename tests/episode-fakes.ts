import { Effect, Layer } from "effect";
import { EpisodeTitler, type TitleContextItem } from "../src/episode-title.ts";
import { NameAdditions } from "../src/name-additions.ts";
import { ThumbnailQuotes } from "../src/thumbnail-quote.ts";
import { Transcriber } from "../src/transcription.ts";
import { VideoTagGenerator } from "../src/video-tags.ts";

/** Calls made to the fake episode metadata services. */
export type EpisodeCalls = {
  transcripts: string[];
  titles: number;
  contexts?: (readonly TitleContextItem[])[];
  nearby: string[][];
  learned: number[][];
};

/** Deterministic stand-ins for transcription and the model-backed episode metadata. */
export function episodeFakes(
  calls: EpisodeCalls = { transcripts: [], titles: 0, nearby: [], learned: [] },
  archivedAudio?: string[],
) {
  const saved = new Map<string, string>();
  return Layer.mergeAll(
    Layer.succeed(
      Transcriber,
      Transcriber.of({
        transcribe: (post, audioIndex, nearby = [], audio) =>
          Effect.sync(() => {
            if (audio) archivedAudio?.push(audio);
            const key = `${post.id}-${audioIndex}`;
            calls.transcripts.push(key);
            calls.nearby.push([...nearby]);
            const text = `Рассказ из голосового ${post.id}.`;
            saved.set(key, text);
            return text;
          }),
        readSaved: (messageId, audioIndex) =>
          Effect.sync(() => saved.get(`${messageId}-${audioIndex}`)),
      }),
    ),
    Layer.succeed(
      EpisodeTitler,
      EpisodeTitler.of({
        title: (voices, context = []) =>
          Effect.sync(() => {
            calls.titles++;
            calls.contexts?.push(context);
            return {
              topic: "о голосовании за участников",
              title: "Мэддисон о голосовании за участников",
              chapters: voices.map((voice, index) => ({
                start: voice.start,
                title: `Глава ${index + 1}`,
              })),
            };
          }),
      }),
    ),
    Layer.succeed(
      NameAdditions,
      NameAdditions.of({
        list: () => Effect.succeed([]),
        learn: (posts) => Effect.sync(() => void calls.learned.push(posts.map((post) => post.id))),
        reject: () => Effect.void,
      }),
    ),
    Layer.succeed(
      ThumbnailQuotes,
      ThumbnailQuotes.of({ generate: () => Effect.succeed("из голосового 13") }),
    ),
    Layer.succeed(
      VideoTagGenerator,
      VideoTagGenerator.of({ generate: () => Effect.succeed(["голосование"]) }),
    ),
  );
}
