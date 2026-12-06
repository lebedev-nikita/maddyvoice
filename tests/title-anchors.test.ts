import { describe, expect, it } from "vite-plus/test";
import { episodeTitlePrompt } from "../src/episode-title.ts";
import { anchorsIn } from "../src/title-style.ts";
import { reviewPrompt } from "../src/topic-review.ts";

describe("title anchors", () => {
  it("finds the anchors a transcript mentions, its bare GTA as GTA 6", () => {
    expect(anchorsIn("Дундук упал перед NASRAL, а в GTA делать нечего.")).toEqual([
      "NASRAL",
      "GTA 6",
    ]);
    expect(anchorsIn("Жду GTA 6.")).toEqual(["GTA 6"]);
    // Another part is not GTA 6, and a common word stays a word until a model confirms the name.
    expect(anchorsIn("Перепрошёл GTA 5, насрал на всё.")).toEqual([]);
    expect(anchorsIn("Поиграл в Blasphemous.")).toEqual([]);
  });

  it("asks the title and its reviewer to keep the anchors the speech mentions", () => {
    const prompt = episodeTitlePrompt([{ start: 0, transcript: "Критика ивента NASRAL." }]);
    expect(prompt).toContain("Речь упоминает NASRAL");
    expect(prompt).not.toContain("GTA без номера");
    expect(episodeTitlePrompt([{ start: 0, transcript: "Прошёл Blasphemous." }])).not.toContain(
      "Речь упоминает",
    );
    expect(reviewPrompt("", "", ["NASRAL", "GTA 6"])).toContain(
      "Имена NASRAL, GTA 6 заголовок может называть",
    );
    expect(reviewPrompt("", "")).not.toContain("может называть намеренно");
  });
});
