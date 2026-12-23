import type { EmoticonPack } from "@/core/types";
import { buildEffectiveEmoticonEntries, buildEffectiveEmoticonMap, selectOriginalEmoticonUrl } from "./room-emoticon-utils";

const SHORTCODE_PATTERN = /:([A-Za-z0-9_+\-]+):/g;
const SHORTCODE_TOKEN_PATTERN = /^:([A-Za-z0-9_+\-]+):$/;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildEffectiveRoomEmoticonMap(
  roomPacks: EmoticonPack[],
  accountPacks: EmoticonPack[] = [],
): Map<string, string> {
  return buildEffectiveEmoticonMap(roomPacks, accountPacks);
}

export const buildRoomEmoticonMap = buildEffectiveRoomEmoticonMap;

export interface RenderedEmoticon {
  shortcode: string;
  src: string;
  emojiId: string | null;
  sha256: string | null;
  hasLocalVerifiedCopy: boolean;
  mime?: string | null;
}

export function buildEffectiveRoomEmoticonRenderMap(
  roomPacks: EmoticonPack[],
  accountPacks: EmoticonPack[] = [],
): Map<string, RenderedEmoticon> {
  const map = new Map<string, RenderedEmoticon>();

  for (const entry of buildEffectiveEmoticonEntries(roomPacks, accountPacks)) {
    const { emoticon } = entry;
    if (!emoticon.shortcode || !emoticon.url || map.has(emoticon.shortcode)) continue;
    map.set(emoticon.shortcode, {
      shortcode: emoticon.shortcode,
      src: selectOriginalEmoticonUrl(emoticon),
      emojiId: emoticon.emoji_id,
      sha256: emoticon.sha256,
      hasLocalVerifiedCopy: emoticon.has_local_verified_copy,
      mime: emoticon.mime ?? null,
    });
  }

  return map;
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
