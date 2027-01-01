import type { Emoticon, EmoticonPack } from "@/core/types";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import {
  buildEffectiveEmoticonMap,
  buildScopedEmoticonEntries,
  selectOriginalEmoticonUrl,
  selectPortableEmoticonMxcUrl,
} from "./room-emoticon-utils";

const SHORTCODE_PATTERN = /:([A-Za-z0-9_+\-]+):/g;
const SHORTCODE_TOKEN_PATTERN = /^:([A-Za-z0-9_+\-]+):$/;

const mxcIndexByRoomEmoticonMap = new WeakMap<
  ReadonlyMap<string, RenderedEmoticon>,
  Map<string, RenderedEmoticon>
>();

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function collectEmoticonMxcUrls(
  emoticon: Pick<Emoticon, "url" | "repair_url" | "image">,
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [emoticon.image.url, emoticon.url, emoticon.repair_url]) {
    const trimmed = candidate?.trim() ?? "";
    if (!trimmed || !isMxcUrl(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    urls.push(trimmed);
  }
  return urls;
}

export function buildEffectiveRoomEmoticonMap(
  roomPacks: EmoticonPack[],
  accountPacks: EmoticonPack[] = [],
  spacePacks: EmoticonPack[] = [],
): Map<string, string> {
  return buildEffectiveEmoticonMap(roomPacks, accountPacks, spacePacks);
}

export const buildRoomEmoticonMap = buildEffectiveRoomEmoticonMap;

export interface RenderedEmoticon {
  shortcode: string;
  src: string;
  emojiId: string | null;
  sha256: string | null;
  hasLocalVerifiedCopy: boolean;
  mime?: string | null;
  portableMxcUrl?: string | null;
  mxcUrls?: readonly string[];
}

export function buildEffectiveRoomEmoticonRenderMap(
  roomPacks: EmoticonPack[],
  accountPacks: EmoticonPack[] = [],
  spacePacks: EmoticonPack[] = [],
): Map<string, RenderedEmoticon> {
  const map = new Map<string, RenderedEmoticon>();

  for (const entry of buildScopedEmoticonEntries({ roomPacks, spacePacks, accountPacks })) {
    const { emoticon } = entry;
    if (!emoticon.shortcode || !emoticon.url || map.has(emoticon.shortcode)) continue;
    map.set(emoticon.shortcode, {
      shortcode: emoticon.shortcode,
      src: selectOriginalEmoticonUrl(emoticon),
      emojiId: emoticon.emoji_id,
      sha256: emoticon.sha256,
      hasLocalVerifiedCopy: emoticon.has_local_verified_copy,
      mime: emoticon.mime ?? null,
      portableMxcUrl: selectPortableEmoticonMxcUrl(emoticon),
      mxcUrls: collectEmoticonMxcUrls(emoticon),
    });
  }

  return map;
}

function getEmoticonMxcIndex(
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>,
): Map<string, RenderedEmoticon> {
  let index = mxcIndexByRoomEmoticonMap.get(roomEmoticonMap);
  if (index) return index;

  index = new Map<string, RenderedEmoticon>();
  for (const emoticon of roomEmoticonMap.values()) {
    let candidates: readonly string[];
    if (emoticon.mxcUrls !== undefined) {
      candidates = emoticon.mxcUrls;
    } else {
      const fallback: string[] = [];
      if (emoticon.portableMxcUrl && isMxcUrl(emoticon.portableMxcUrl)) {
        fallback.push(emoticon.portableMxcUrl);
      }
      if (isMxcUrl(emoticon.src)) {
        fallback.push(emoticon.src);
      }
      candidates = fallback;
    }
    for (const candidate of candidates) {
      if (isMxcUrl(candidate) && !index.has(candidate)) {
        index.set(candidate, emoticon);
      }
    }
  }

  mxcIndexByRoomEmoticonMap.set(roomEmoticonMap, index);
  return index;
}

export function findRoomEmoticonByMxcUrl(
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>,
  mxcUrl: string,
): RenderedEmoticon | undefined {
  if (!isMxcUrl(mxcUrl) || roomEmoticonMap.size === 0) return undefined;
  return getEmoticonMxcIndex(roomEmoticonMap).get(mxcUrl);
}

export function getRoomEmoticonShortcodeFromToken(value: string): string | null {
  const match = SHORTCODE_TOKEN_PATTERN.exec(value);
  return match?.[1] ?? null;
}

export function renderTextWithEmoticonsToHtml(
  text: string,
  emoticonMap: ReadonlyMap<string, RenderedEmoticon>,
): string | null {
  if (emoticonMap.size === 0 || !text.includes(":")) return null;

  let lastIndex = 0;
  let replaced = false;
  let html = "";

  for (const match of text.matchAll(SHORTCODE_PATTERN)) {
    const shortcode = match[1];
    const token = match[0];
    const index = match.index ?? -1;
    if (!shortcode || index < 0) continue;

    const emoticon = emoticonMap.get(shortcode);
    if (!emoticon) continue;

    html += escapeHtml(text.slice(lastIndex, index));
    html += `<img data-mx-emoticon src="${escapeHtml(emoticon.src)}" alt="${escapeHtml(shortcode)}" title="${escapeHtml(token)}"${emoticon.emojiId ? ` data-emoji-id="${escapeHtml(emoticon.emojiId)}"` : ""}${emoticon.sha256 ? ` data-emoji-sha256="${escapeHtml(emoticon.sha256)}"` : ""}${emoticon.hasLocalVerifiedCopy ? ` data-has-local-verified-copy="true"` : ""}${` data-last-known-url="${escapeHtml(emoticon.src)}"`}>`;
    lastIndex = index + token.length;
    replaced = true;
  }

  if (!replaced) return null;

  html += escapeHtml(text.slice(lastIndex));
  return html.replaceAll("\n", "<br>");
}
