import emojiMartData from "@emoji-mart/data";
import type { EmojiMartData } from "@emoji-mart/data";
import {
  EMOJI_MART_FREQUENT_CHANGED_EVENT,
  EMOJI_PICKER_MAX_FREQUENT_ROWS,
  EMOJI_PICKER_PER_LINE,
  notifyEmojiMartFrequentChanged,
} from "@/shared/emoji-picker";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import {
  findRoomEmoticonByMxcUrl,
  getRoomEmoticonShortcodeFromToken,
  type RenderedEmoticon,
} from "./emoticons/emoticon-rendering";

export interface QuickReactionItem {
  wireKey: string;
  frequentToken: string;
  label: string;
  shortcode?: string;
}

export {
  EMOJI_MART_FREQUENT_CHANGED_EVENT,
  EMOJI_PICKER_MAX_FREQUENT_ROWS,
  EMOJI_PICKER_PER_LINE,
  notifyEmojiMartFrequentChanged,
};

const FREQUENTLY_STORAGE_KEY = "emoji-mart.frequently";
const LAST_STORAGE_KEY = "emoji-mart.last";
const CUSTOM_EMOJI_PREFIX = "room-";
const DEFAULT_FREQUENT_EMOJI_IDS = [
  "+1",
  "grinning",
  "kissing_heart",
  "heart_eyes",
  "laughing",
  "stuck_out_tongue_winking_eye",
  "sweat_smile",
  "joy",
  "scream",
  "disappointed",
  "unamused",
  "weary",
  "sob",
  "sunglasses",
  "heart",
] as const;

type FrequencyIndex = Record<string, number>;

const data = emojiMartData as EmojiMartData;

let nativeIdByEmoji: Map<string, string> | null = null;

function getStorageItem(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function setStorageItem(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Emoji Mart treats localStorage as best-effort; mirror that behavior.
  }
}

function readFrequencyIndex(): FrequencyIndex | null {
  const raw = getStorageItem(FREQUENTLY_STORAGE_KEY);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

    const entries = Object.entries(parsed).filter(
      (entry): entry is [string, number] =>
        typeof entry[0] === "string"
        && typeof entry[1] === "number"
        && Number.isFinite(entry[1]),
    );
    return Object.fromEntries(entries);
  } catch {
    return null;
  }
}

function buildDefaultFrequencyIndex(perLine = EMOJI_PICKER_PER_LINE): FrequencyIndex {
  return Object.fromEntries(
    DEFAULT_FREQUENT_EMOJI_IDS.slice(0, perLine).map((emojiId, index) => [
      emojiId,
      perLine - index,
    ]),
  );
}

function emojiLookupKey(native: string): string {
  // Matrix reaction keys may explicitly request text or emoji presentation.
  return native.replace(/[\uFE0E\uFE0F]/gu, "");
}

function nativeEmojiId(key: string): string | undefined {
  if (!nativeIdByEmoji) {
    nativeIdByEmoji = new Map();
    for (const emoji of Object.values(data.emojis)) {
      for (const skin of emoji.skins) {
        const name = emojiLookupKey(skin.native);
        if (!nativeIdByEmoji.has(name)) nativeIdByEmoji.set(name, emoji.id);
      }
    }
  }
  return nativeIdByEmoji.get(emojiLookupKey(key));
}

export function reactionShortcode(key: string): string {
  const id = nativeEmojiId(key);
  if (id === "+1") return ":thumbsup:";
  if (id === "-1") return ":thumbsdown:";
  return id ? `:${id}:` : key;
}

function isDefaultSeededFrequencyIndex(index: FrequencyIndex, perLine: number): boolean {
  const defaults = buildDefaultFrequencyIndex(perLine);
  const exactSeedMatches = Object.entries(defaults).filter(
    ([emojiId, score]) => index[emojiId] === score,
  ).length;

  return exactSeedMatches >= Math.min(3, Object.keys(defaults).length);
}

function toStoredEmojiId(
  reactionKey: string,
  roomEmoticonMap?: ReadonlyMap<string, RenderedEmoticon>,
): string | null {
  const shortcode = getRoomEmoticonShortcodeFromToken(reactionKey);
  if (shortcode) return `${CUSTOM_EMOJI_PREFIX}${shortcode}`;

  if (roomEmoticonMap && isMxcUrl(reactionKey)) {
    const emoticon = findRoomEmoticonByMxcUrl(roomEmoticonMap, reactionKey);
    if (emoticon?.shortcode) return `${CUSTOM_EMOJI_PREFIX}${emoticon.shortcode}`;
  }

  return nativeEmojiId(reactionKey) ?? null;
}

function getFrequentEmojiIds({
  maxFrequentRows = EMOJI_PICKER_MAX_FREQUENT_ROWS,
  perLine = EMOJI_PICKER_PER_LINE,
}: {
  maxFrequentRows?: number;
  perLine?: number;
} = {}): string[] {
  if (!maxFrequentRows) return [];

  const index = readFrequencyIndex();
  if (!index) {
    return DEFAULT_FREQUENT_EMOJI_IDS.slice(0, perLine);
  }

  const max = maxFrequentRows * perLine;
  const defaultSeed = isDefaultSeededFrequencyIndex(index, perLine)
    ? buildDefaultFrequencyIndex(perLine)
    : {};
  const rankedEmojiIds = Object.entries(index)
    .map(([emojiId, score]) => ({
      emojiId,
      score: Math.max(0, score - (defaultSeed[emojiId] ?? 0)),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => {
      if (a.score === b.score) return a.emojiId.localeCompare(b.emojiId);
      return b.score - a.score;
    })
    .map(({ emojiId }) => emojiId);

  if (rankedEmojiIds.length === 0) {
    return DEFAULT_FREQUENT_EMOJI_IDS.slice(0, perLine);
  }

  return rankedEmojiIds.slice(0, max);
}

function resolveEmojiIdToReactionKey(
  emojiId: string,
  roomEmoticonMap: ReadonlyMap<string, unknown>,
): string | null {
  if (emojiId.startsWith(CUSTOM_EMOJI_PREFIX)) {
    const shortcode = emojiId.slice(CUSTOM_EMOJI_PREFIX.length);
    return roomEmoticonMap.has(shortcode) ? `:${shortcode}:` : null;
  }

  const nativeEmojiId = data.aliases[emojiId] ?? emojiId;
  return data.emojis[nativeEmojiId]?.skins[0]?.native ?? null;
}

export function getEmojiMartFrequentReactionKeys({
  limit = 3,
  roomEmoticonMap,
}: {
  limit?: number;
  roomEmoticonMap: ReadonlyMap<string, unknown>;
}): string[] {
  const reactionKeys: string[] = [];
  const addReactionKey = (key: string | null) => {
    if (!key || reactionKeys.includes(key)) return;
    reactionKeys.push(key);
  };

  for (const emojiId of getFrequentEmojiIds()) {
    addReactionKey(resolveEmojiIdToReactionKey(emojiId, roomEmoticonMap));
    if (reactionKeys.length >= limit) return reactionKeys;
  }

  for (const emojiId of DEFAULT_FREQUENT_EMOJI_IDS) {
    addReactionKey(resolveEmojiIdToReactionKey(emojiId, roomEmoticonMap));
    if (reactionKeys.length >= limit) return reactionKeys;
  }

  return reactionKeys;
}

function resolvePortableQuickReactionWireKey(
  shortcode: string,
  emoticon: RenderedEmoticon,
): string {
  if (emoticon.portableMxcUrl && isMxcUrl(emoticon.portableMxcUrl)) {
    return emoticon.portableMxcUrl;
  }
  if (isMxcUrl(emoticon.src)) {
    return emoticon.src;
  }
  return `:${shortcode}:`;
}

function resolveEmojiIdToQuickReaction(
  emojiId: string,
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>,
): QuickReactionItem | null {
  if (emojiId.startsWith(CUSTOM_EMOJI_PREFIX)) {
    const shortcode = emojiId.slice(CUSTOM_EMOJI_PREFIX.length);
    const emoticon = roomEmoticonMap.get(shortcode);
    if (!emoticon) return null;
    const wireKey = resolvePortableQuickReactionWireKey(shortcode, emoticon);
    return {
      wireKey,
      frequentToken: `:${shortcode}:`,
      label: `:${shortcode}:`,
      ...(isMxcUrl(wireKey) ? { shortcode: `:${shortcode}:` } : {}),
    };
  }

  const resolvedId = data.aliases[emojiId] ?? emojiId;
  const native = data.emojis[resolvedId]?.skins[0]?.native ?? null;
  if (!native) return null;
  return {
    wireKey: native,
    frequentToken: native,
    label: native,
  };
}

export function getEmojiMartFrequentQuickReactions({
  limit = 3,
  roomEmoticonMap,
}: {
  limit?: number;
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
}): QuickReactionItem[] {
  const items: QuickReactionItem[] = [];
  const seenWireKeys = new Set<string>();
  const addItem = (item: QuickReactionItem | null) => {
    if (!item || seenWireKeys.has(item.wireKey)) return;
    seenWireKeys.add(item.wireKey);
    items.push(item);
  };

  for (const emojiId of getFrequentEmojiIds()) {
    addItem(resolveEmojiIdToQuickReaction(emojiId, roomEmoticonMap));
    if (items.length >= limit) return items;
  }

  for (const emojiId of DEFAULT_FREQUENT_EMOJI_IDS) {
    addItem(resolveEmojiIdToQuickReaction(emojiId, roomEmoticonMap));
    if (items.length >= limit) return items;
  }

  return items;
}

export function recordEmojiMartFrequentReaction(
  reactionKey: string,
  roomEmoticonMap?: ReadonlyMap<string, RenderedEmoticon>,
): void {
  const emojiId = toStoredEmojiId(reactionKey, roomEmoticonMap);
  if (!emojiId) return;

  const index = readFrequencyIndex() ?? {};
  index[emojiId] = (index[emojiId] ?? 0) + 1;
  setStorageItem(LAST_STORAGE_KEY, emojiId);
  setStorageItem(FREQUENTLY_STORAGE_KEY, index);
  notifyEmojiMartFrequentChanged();
}
