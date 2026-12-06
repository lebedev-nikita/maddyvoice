import { mentions } from "./names.ts";
import { withGtaPart } from "./topic.ts";

export const titleStyle =
  `Заголовок короткий и прямой: действие в подходящем времени либо «о» и тема. ` +
  `Убирай вводную упаковку вроде «рассказывает, как», «рассказывает, почему» и «объясняет, как». ` +
  `Назови предмет разговора, сохраняя естественную речь. Не добавляй оценки и усиления от себя. ` +
  `Не достраивай предысторию и изменения положения героя, которых речь прямо не устанавливает. ` +
  `Не раскрывай панчлайн, развязку анекдота, неожиданный результат сравнения или финальный поворот. ` +
  `В заголовке сравнения оставляй предметы сравнения, а не итог или оценку результата, даже косвенную. ` +
  `В таких случаях назови саму ситуацию или сравнение, сохранив неожиданную деталь для просмотра. `;

/**
 * Names viewers search for most. An episode's title carries each one its speech mentions and
 * ties to the main topic, however few words it gets. Spell them as the published title does.
 */
const titleAnchors = ["NASRAL", "GTA 6"];

/** The anchors a transcript mentions, its bare GTA read as GTA 6 the way titles read it. */
export function anchorsIn(transcript: string) {
  const text = withGtaPart(transcript);
  return titleAnchors.filter((anchor) => mentions(anchor, text));
}
