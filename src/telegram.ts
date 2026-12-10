import { type Cheerio, type CheerioAPI, load } from "cheerio";
import type { Element } from "domhandler";
import { Context, Effect, Layer, Schema } from "effect";
import { AppError, attempt, checkedFetch, Settings } from "./core.ts";

const ReactionSchema = Schema.Struct({
  emoji: Schema.String,
  image: Schema.String,
  count: Schema.String,
  paid: Schema.Boolean,
});

// What the video's post card shows; waveforms align with Post.audio (Telegram's 5-bit levels).
const CardSchema = Schema.Struct({
  author: Schema.String,
  avatar: Schema.String,
  views: Schema.String,
  edited: Schema.Boolean,
  reactions: Schema.Array(ReactionSchema),
  waveforms: Schema.Array(Schema.Array(Schema.Int)),
});

export const PostSchema = Schema.Struct({
  id: Schema.Int,
  url: Schema.String,
  date: Schema.String,
  text: Schema.String,
  audio: Schema.Array(Schema.String),
  images: Schema.Array(Schema.String),
  forwarded: Schema.Boolean,
  card: Schema.optional(CardSchema),
});
export type Post = typeof PostSchema.Type;
export type Page = { posts: readonly Post[]; before: number | undefined };

/** Voice sources in order, each with Telegram's 5-bit waveform (empty when absent or malformed). */
function voiceWaveforms($: CheerioAPI, node: Cheerio<Element>): Map<string, number[]> {
  const waveforms = new Map<string, number[]>();
  for (const audio of node
    .find(".tgme_widget_message_voice_player audio, audio.tgme_widget_message_voice")
    .toArray()) {
    const source = $(audio).attr("src") ?? $(audio).find("source").attr("src");
    if (!source || waveforms.has(source)) continue;
    const levels = ($(audio).attr("data-waveform") ?? "").split(",").map(Number);
    const valid = levels.every((level) => Number.isInteger(level) && level >= 0 && level <= 31);
    waveforms.set(source, valid ? levels : []);
  }
  return waveforms;
}

function postCard($: CheerioAPI, node: Cheerio<Element>, waveforms: number[][]) {
  const reactions = node
    .find(".tgme_reaction")
    .toArray()
    .map((reaction) => {
      const item = $(reaction);
      const emoji = item.find("b").text();
      const style = item.find("i.emoji").attr("style") ?? "";
      return {
        emoji,
        image: /url\(['"]?(.*?)['"]?\)/.exec(style)?.[1] ?? "",
        count: item.text().replace(emoji, "").trim(),
        paid: item.hasClass("tgme_reaction_paid"),
      };
    });
  return {
    author: node.find(".tgme_widget_message_owner_name").text().trim(),
    avatar: node.find(".tgme_widget_message_user_photo img").attr("src") ?? "",
    views: node.find(".tgme_widget_message_views").text().trim(),
    edited: node.find(".tgme_widget_message_meta").text().includes("edited"),
    reactions,
    waveforms,
  };
}

export function parsePage(html: string, channel: string): Page {
  const $ = load(html);
  const posts: Post[] = [];
  $(".tgme_widget_message[data-post]").each((_, element) => {
    const node = $(element);
    const reference = node.attr("data-post") ?? "";
    if (!reference.startsWith(`${channel}/`)) return;
    const id = Number(reference.split("/")[1]);
    const date = node.find(".tgme_widget_message_date time").attr("datetime");
    if (!Number.isSafeInteger(id) || id <= 0 || !date || !Number.isFinite(Date.parse(date))) {
      throw new Error("Telegram changed its message markup: missing ID or date");
    }
    const waveforms = voiceWaveforms($, node);
    const audio = [...waveforms.keys()];
    if (node.find(".tgme_widget_message_voice_player").length > 0 && audio.length === 0) {
      throw new Error(`Voice #${id} has no downloadable audio in the public preview`);
    }
    const images = node
      .find(".tgme_widget_message_photo_wrap")
      .toArray()
      .filter(
        (image) =>
          $(image).parents(".tgme_widget_message_link_preview, .tgme_widget_message_reply")
            .length === 0,
      )
      .flatMap((image) => {
        const style = $(image).attr("style") ?? "";
        const source = /background-image\s*:\s*url\(['"]?(.*?)['"]?\)/i.exec(style)?.[1];
        return source ? [source] : [];
      });
    const body = node.find(".tgme_widget_message_text").first().clone();
    body.find("br").replaceWith("\n");
    posts.push(
      Schema.decodeUnknownSync(PostSchema)({
        id,
        url: `https://t.me/${channel}/${id}`,
        date: new Date(date).toISOString(),
        text: body.text().trim(),
        audio: [...new Set(audio)],
        images: [...new Set(images)],
        forwarded: node.find(".tgme_widget_message_forwarded_from").length > 0,
        card: postCard($, node, [...waveforms.values()]),
      }),
    );
  });
  if (posts.length === 0)
    throw new Error("No messages found: the channel is unavailable or Telegram changed its markup");
  const beforeText = $("a.tme_messages_more[data-before]").attr("data-before");
  const before = beforeText ? Number(beforeText) : undefined;
  if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
    throw new Error("Invalid Telegram pagination cursor");
  }
  return { posts: posts.sort((a, b) => a.id - b.id), before };
}

/** The channel's current title and photo address; the page serves the photo at 320 × 320. */
export type ChannelProfile = { readonly title: string; readonly photo: string };

/** Title and photo on a channel's public page, `https://t.me/<channel>`. */
export function parseChannelProfile(html: string): ChannelProfile {
  const $ = load(html);
  const title = $(".tgme_page_title").first().text().replace(/\s+/g, " ").trim();
  const photo = $("img.tgme_page_photo_image").attr("src");
  if (!title)
    throw new Error("No channel title: the channel is unavailable or Telegram changed its markup");
  if (!photo)
    throw new Error("No channel photo: the channel has none or Telegram changed its markup");
  return { title, photo };
}

export async function channelProfile(
  channel: string,
  signal: AbortSignal,
): Promise<ChannelProfile> {
  const response = await checkedFetch(`https://t.me/${channel}`, {
    signal,
    headers: { "User-Agent": "maddyvoice/0.1" },
  });
  return parseChannelProfile(await response.text());
}

/** Up to 20 posts before `before` on the channel's public feed, oldest first. */
async function channelPage(
  channel: string,
  before: number | undefined,
  signal: AbortSignal,
): Promise<Page> {
  const url = new URL(`https://t.me/s/${channel}`);
  if (before !== undefined) url.searchParams.set("before", String(before));
  const response = await checkedFetch(url.href, {
    signal,
    headers: { "User-Agent": "maddyvoice/0.1" },
  });
  return parsePage(await response.text(), channel);
}

/** The post as the public feed shows it now, or undefined once it is gone. */
export async function channelPost(
  channel: string,
  id: number,
  signal: AbortSignal,
): Promise<Post | undefined> {
  return (await channelPage(channel, id + 1, signal)).posts.find((post) => post.id === id);
}

export class Telegram extends Context.Service<
  Telegram,
  {
    page(before?: number): Effect.Effect<Page, AppError>;
    post(id: number): Effect.Effect<Post, AppError>;
  }
>()("maddyvoice/Telegram") {
  static readonly layer = Layer.effect(
    Telegram,
    Effect.gen(function* () {
      const config = yield* Settings;
      const page = (before?: number) =>
        attempt("Read Telegram feed", (signal) => channelPage(config.channel, before, signal));
      const post = Effect.fn("Telegram.post")(function* (id: number) {
        const message = yield* attempt("Read Telegram feed", (signal) =>
          channelPost(config.channel, id, signal),
        );
        if (!message)
          return yield* new AppError({ message: `Telegram post #${id} is unavailable` });
        return message;
      });
      return Telegram.of({ page, post });
    }),
  );
}
