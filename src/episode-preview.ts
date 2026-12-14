import { DateTime, Effect } from "effect";
import { AppError, json } from "./core.ts";
import { episodeGapMs, groupEpisodes, type Recording } from "./episode.ts";
import {
  chapterLines,
  EpisodeTitler,
  priorVoiceContextLimit,
  type TitleContextItem,
} from "./episode-title.ts";
import { Media } from "./media.ts";
import { Telegram, type Post } from "./telegram.ts";
import { Transcriber } from "./transcription.ts";

const time = (post: Post) => Date.parse(post.date);
const maxPriorPages = 20;

function priorRecordings(feed: readonly Post[], first: Recording): Recording[] {
  const result: Recording[] = [];
  for (const post of feed) {
    if (post.forwarded || post.id > first.post.id) continue;
    for (let audioIndex = 0; audioIndex < post.audio.length; audioIndex++) {
      if (post.id === first.post.id && audioIndex >= first.audioIndex) continue;
      result.push({ post, audioIndex });
    }
  }
  return result;
}

/** Author's nearby text posts and any non-empty captions attached to the episode's voices. */
export function postContext(
  notes: readonly Post[],
  recordings: readonly Recording[],
): TitleContextItem[] {
  const byId = new Map<number, Post>();
  for (const note of notes) if (note.text.trim()) byId.set(note.id, note);
  for (const { post } of recordings) if (post.text.trim()) byId.set(post.id, post);
  return [...byId.values()]
    .sort((a, b) => a.id - b.id)
    .map((post) => ({ kind: "post", publishedAt: post.date, text: post.text.trim() }));
}

/** The episode containing a voice among the posts read so far, with the edges of both. */
function episodeOf(posts: Iterable<Post>, messageId: number, knownEpisode?: readonly Recording[]) {
  const feed = [...posts].sort((a, b) => a.id - b.id);
  const episode =
    knownEpisode ??
    groupEpisodes(feed).find((recordings) =>
      recordings.some((recording) => recording.post.id === messageId),
    );
  return (
    episode && {
      episode,
      first: time(episode[0]!.post),
      last: time(episode.at(-1)!.post),
      oldest: feed[0] ?? episode[0]!.post,
      latest: feed.at(-1) ?? episode[0]!.post,
      feed,
    }
  );
}

/**
 * The episode containing a voice. Reads the feed outwards from the voice until a full gap
 * without voices lies on both sides; `complete` is false while later voices may still join.
 * `notes` are the author's text posts within half a gap of the episode's voices, `nearby`
 * their texts, and `prior` up to `priorLimit` earlier recordings when requested.
 */
export const episodeAround = Effect.fn("episodeAround")(function* (
  messageId: number,
  knownEpisode?: readonly Recording[],
  priorLimit = 0,
) {
  const telegram = yield* Telegram;
  const newest = Math.max(...(yield* telegram.page()).posts.map((post) => post.id));
  // The publisher already knows the episode's membership, even if its voices disappear
  // from the public feed. The feed still supplies nearby text posts for name hints.
  const posts = new Map<number, Post>();
  // Set once the page holding the channel's first messages has been read.
  let start = false;
  const load = Effect.fn("episodeAround.load")(function* (before: number) {
    yield* Effect.sleep("300 millis");
    const page = yield* telegram.page(before);
    const fresh = page.posts.filter((post) => !posts.has(post.id));
    for (const post of fresh) posts.set(post.id, post);
    start ||= page.before === undefined;
    return { fresh: fresh.length > 0, lowest: Math.min(...page.posts.map((post) => post.id)) };
  });
  // Read pages from `before` back down to the known posts so none between is missed.
  const loadDownTo = Effect.fn("episodeAround.loadDownTo")(function* (
    before: number,
    known: number,
  ) {
    for (let cursor = before; ;) {
      const page = yield* load(cursor);
      if (!page.fresh || page.lowest <= known) return;
      cursor = page.lowest;
    }
  });
  const loadPrior = Effect.fn("episodeAround.loadPrior")(function* (
    firstRecording: Recording,
    initialFeed: readonly Post[],
    initialOldest: Post,
  ) {
    if (priorLimit <= 0) return [] as readonly Recording[];
    let oldestLoaded = initialOldest;
    let prior = priorRecordings(initialFeed, firstRecording);
    for (let pages = 0; !start && prior.length < priorLimit && pages < maxPriorPages; pages++) {
      if (!(yield* load(oldestLoaded.id)).fresh) break;
      const updated = [...posts.values()].sort((a, b) => a.id - b.id);
      oldestLoaded = updated[0] ?? oldestLoaded;
      prior = priorRecordings(updated, firstRecording);
    }
    return prior.slice(-priorLimit);
  });
  yield* load(messageId + 1);
  let ahead = messageId;
  for (let pages = 0; pages < 100; pages++) {
    const found = episodeOf(posts.values(), messageId, knownEpisode);
    if (!found)
      return yield* new AppError({
        message: `Telegram post #${messageId} is not an original voice message`,
      });
    const { episode, first, last, oldest, latest, feed } = found;
    if (!start && time(oldest) > first - episodeGapMs) yield* load(oldest.id);
    else if (latest.id < newest && time(latest) < last + episodeGapMs) {
      ahead = Math.min(Math.max(ahead, latest.id) + 21, newest + 1);
      yield* loadDownTo(ahead, latest.id);
    } else {
      const prior = yield* loadPrior(episode[0]!, feed, oldest);
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const notes = feed.filter(
        (post) =>
          !post.forwarded &&
          post.audio.length === 0 &&
          post.text.trim() &&
          time(post) >= first - episodeGapMs / 2 &&
          time(post) < last + episodeGapMs / 2,
      );
      return {
        episode,
        prior,
        notes,
        nearby: notes.map((post) => post.text),
        complete: latest.id < newest || now - last >= episodeGapMs,
      };
    }
  }
  return yield* new AppError({ message: `The episode around #${messageId} is too long to load` });
});

export const previewEpisode = Effect.fn("previewEpisode")(function* (messageId: number) {
  const media = yield* Media;
  const transcriber = yield* Transcriber;
  const titler = yield* EpisodeTitler;
  const { episode, prior, notes, nearby, complete } = yield* episodeAround(
    messageId,
    undefined,
    priorVoiceContextLimit,
  );
  const transcripts = yield* Effect.forEach(episode, (recording) =>
    transcriber.transcribe(recording.post, recording.audioIndex, nearby),
  );
  const priorVoices: TitleContextItem[] = [];
  for (const recording of prior) {
    const text = yield* transcriber.readSaved(recording.post.id, recording.audioIndex);
    if (text?.trim())
      priorVoices.push({ kind: "voice", publishedAt: recording.post.date, text: text.trim() });
  }
  const context = [...priorVoices, ...postContext(notes, episode)];
  const first = episode[0]!.post;
  // Published episodes will take the scene from their own number; until then the first
  // voice stands in for it.
  const result = yield* media.renderEpisode(episode, first.id, `preview-episode-${first.id}`);
  const voices = transcripts.map((transcript, index) => ({
    start: result.starts[index]!,
    publishedAt: episode[index]!.post.date,
    transcript,
  }));
  const { title, chapters } = yield* titler.title(voices, context);
  console.log(
    json({
      path: result.path,
      sha256: result.sha256,
      size: result.size,
      duration: result.duration,
      complete,
      title,
      chapters: chapterLines(chapters, result.duration),
      voices: episode.map((recording, index) => ({
        source: recording.post.url,
        publishedAt: recording.post.date,
        start: result.starts[index],
        transcript: transcripts[index],
      })),
    }),
  );
});
