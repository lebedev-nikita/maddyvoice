import { describe, expect, it } from "vite-plus/test";
import { Effect, Layer } from "effect";
import {
  chapterLines,
  chapterTime,
  EpisodeTitler,
  episodeTitlePrompt,
  normalizeTitleContext,
  priorVoiceContextLimit,
  validateEpisodeDraft,
  type TitleContextItem,
} from "../src/episode-title.ts";
import { ModelProxy, type ModelRequest } from "../src/model.ts";

const voices = [
  { start: 0, transcript: "Короче, по Давгу возможна отмена голосования." },
  { start: 10.7, transcript: "Решение по Озону и VJLink ставится на паузу." },
  { start: 328.1, transcript: "Мы нашли решение: кандидаты пройдут Baby Steps за один стрим." },
  { start: 3725, transcript: "Давг прошёл Baby Steps, Озон тоже неплохо играет." },
];

describe("episode title and chapters", () => {
  it("passes every transcript with its start and asks for the main topic", () => {
    const prompt = episodeTitlePrompt(voices);
    const data = JSON.parse(prompt.split("\n").at(-1)!);
    expect(data.voices.map((voice: { start: string }) => voice.start)).toEqual([
      "0:00",
      "0:10",
      "5:28",
      "1:02:05",
    ]);
    expect(prompt).toContain("основной теме");
    expect(prompt).toContain("Не перечисляй темы");
  });

  it("gives every voice its own chapter", () => {
    const titles = [
      "Отмена для Давга",
      "Пауза в решении",
      "Испытание Baby Steps",
      "Итоги прохождения",
    ];
    const draft = validateEpisodeDraft(
      { topic: "о голосовании за участников ивента", chapters: titles },
      voices,
    );
    expect(draft.chapters).toEqual(
      titles.map((title, index) => ({ start: voices[index]!.start, title })),
    );
    for (const chapters of [titles.slice(1), [...titles, "Лишняя"], [...titles.slice(0, 3), "Я"]])
      expect(() =>
        validateEpisodeDraft({ topic: "о голосовании за участников", chapters }, voices),
      ).toThrow();
  });

  it("writes YouTube chapter lines and lets a voice under ten seconds open the next", () => {
    const chapters = [
      { start: 0, title: "Отмена для Давга" },
      { start: 10.7, title: "Пауза в решении" },
      { start: 328.1, title: "Испытание Baby Steps" },
    ];
    expect(chapterLines(chapters, 400)).toEqual([
      "0:00 Отмена для Давга",
      "0:10 Пауза в решении",
      "5:28 Испытание Baby Steps",
    ]);
    expect(chapterLines(chapters.slice(0, 2), 400)).toEqual([]);
    expect(
      chapterLines(
        [{ start: 0, title: "Короткое" }, { start: 5, title: "Начало" }, ...chapters.slice(1)],
        335,
      ),
      // The short last voice joins the one before, leaving two chapters: too few for YouTube.
    ).toEqual([]);
    expect(
      chapterLines(
        [{ start: 0, title: "Короткое" }, { start: 5, title: "Начало" }, ...chapters.slice(1)],
        400,
      ),
    ).toEqual(["0:00 Начало", "0:10 Пауза в решении", "5:28 Испытание Baby Steps"]);
    expect(chapterTime(3725.9)).toBe("1:02:05");
  });

  it("returns the reviewed title with the chapters of the same draft", async () => {
    const requests: ModelRequest[] = [];
    const drafts = [
      { topic: "о первом черновике", chapters: ["Первый", "Первый", "Первый", "Первый"] },
      { topic: "о голосовании за участников", chapters: ["Отмена", "Пауза", "Проверка", "Итоги"] },
    ];
    const proxy = Layer.succeed(
      ModelProxy,
      ModelProxy.of({
        model: "test",
        json: (request) => {
          requests.push(request);
          if (request.prompt.startsWith("Ниже расшифровки")) return Effect.succeed(drafts.shift());
          const supported = requests.length > 2;
          return Effect.succeed({
            supported,
            claims: [{ claim: "Речь о голосовании", quote: supported ? "Решение по Озону" : null }],
            reason: "Проверено по расшифровке",
          });
        },
      }),
    );
    const result = await Effect.runPromise(
      EpisodeTitler.use((titler) => titler.title(voices)).pipe(
        Effect.provide(EpisodeTitler.layer.pipe(Layer.provide(proxy))),
      ),
    );
    expect(result).toEqual({
      topic: "о голосовании за участников",
      title: "Мэддисон о голосовании за участников",
      chapters: ["Отмена", "Пауза", "Проверка", "Итоги"].map((title, index) => ({
        start: voices[index]!.start,
        title,
      })),
    });
    expect(requests).toHaveLength(4);
  });

  it("caps prior voice context at ten most recent entries and bounds total length", () => {
    const many: TitleContextItem[] = [
      ...Array.from({ length: 13 }, (_, index) => ({
        kind: "voice" as const,
        publishedAt: `2026-12-${String(index + 1).padStart(2, "0")}T10:00:00.000Z`,
        text: `Голосовое ${index + 1}`,
      })),
      { kind: "post", publishedAt: "2026-12-14T09:00:00.000Z", text: "   " },
      { kind: "post", publishedAt: "2026-12-14T10:00:00.000Z", text: " Пост рядом " },
    ];
    const normalized = normalizeTitleContext(many);
    expect(normalized.filter((item) => item.kind === "voice")).toHaveLength(priorVoiceContextLimit);
    expect(normalized[0]!.text).toBe("Голосовое 4");
    expect(normalized.at(-2)!.text).toBe("Голосовое 13");
    expect(normalized.at(-1)).toEqual({
      kind: "post",
      publishedAt: "2026-12-14T10:00:00.000Z",
      text: "Пост рядом",
    });

    const huge: TitleContextItem[] = [
      { kind: "voice", text: "а".repeat(25_000) },
      { kind: "voice", text: "б".repeat(25_000) },
      { kind: "post", text: "Короткий пост рядом" },
    ];
    expect(normalizeTitleContext(huge).map((item) => item.text[0])).toEqual(["б", "К"]);
  });

  it("passes broader context to generator and reviewer so unnamed subjects can be named", async () => {
    const context: TitleContextItem[] = [
      {
        kind: "voice",
        publishedAt: "2026-12-10T14:00:00.000Z",
        text: "Стартует наш ивент NASRAL, будет жёстко.",
      },
      {
        kind: "post",
        publishedAt: "2026-12-12T17:50:00.000Z",
        text: "Щас запишу итоги.",
      },
    ];
    const current = [
      {
        start: 0,
        publishedAt: "2026-12-12T18:00:00.000Z",
        transcript: "Короче, подвожу итоги ивента, всё прошло отлично.",
      },
    ];
    const prompt = episodeTitlePrompt(current, context);
    // An anchor only in prior context must not trigger the speech-anchor rule.
    expect(prompt).not.toContain("Речь упоминает NASRAL");
    expect(prompt).toContain("только для голосовых текущего выпуска");
    const payload = JSON.parse(prompt.split("\n").at(-1)!);
    expect(payload.context).toEqual(context);
    expect(payload.voices[0].publishedAt).toBe("2026-12-12T18:00:00.000Z");

    const requests: ModelRequest[] = [];
    const proxy = Layer.succeed(
      ModelProxy,
      ModelProxy.of({
        model: "test",
        json: (request) => {
          requests.push(request);
          if (request.prompt.startsWith("Ниже расшифровки"))
            return Effect.succeed({
              topic: "подводит итоги ивента NASRAL",
              chapters: ["Итоги ивента NASRAL"],
            });
          return Effect.succeed({
            supported: true,
            claims: [
              { claim: "Мэддисон подводит итоги ивента", quote: "подвожу итоги ивента" },
              { claim: "Ивент называется NASRAL", quote: "наш ивент NASRAL" },
            ],
            reason: "Итоги есть в речи, название ивента подтверждается предыдущим голосовым.",
          });
        },
      }),
    );
    const result = await Effect.runPromise(
      EpisodeTitler.use((titler) => titler.title(current, context)).pipe(
        Effect.provide(EpisodeTitler.layer.pipe(Layer.provide(proxy))),
      ),
    );
    expect(result.title).toBe("Мэддисон подводит итоги ивента NASRAL");
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1]!.prompt.split("\n").at(-1)!).context).toEqual(context);
  });
});
