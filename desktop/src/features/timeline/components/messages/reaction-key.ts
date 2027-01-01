import type { TFunction } from "i18next";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import {
  findRoomEmoticonByMxcUrl,
  getRoomEmoticonShortcodeFromToken,
  type RenderedEmoticon,
} from "../emoticons/emoticon-rendering";
import { reactionShortcode } from "../emoji-mart-frequent";

export type ReactionPresentation =
  | {
      kind: "known-custom";
      emoticon: RenderedEmoticon;
      shortcode: string;
      src: string;
    }
  | {
      kind: "foreign-mxc";
      mxcUrl: string;
    }
  | {
      kind: "text";
      text: string;
    };

export function resolveReactionPresentation(
  reactionKey: string,
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>,
): ReactionPresentation {
  const shortcode = getRoomEmoticonShortcodeFromToken(reactionKey);
  if (shortcode) {
    const emoticon = roomEmoticonMap.get(shortcode);
    if (emoticon) {
      return {
        kind: "known-custom",
        emoticon,
        shortcode,
        src: emoticon.src,
      };
    }
  }

  if (isMxcUrl(reactionKey)) {
    const emoticon = findRoomEmoticonByMxcUrl(roomEmoticonMap, reactionKey);
    if (emoticon) {
      return {
        kind: "known-custom",
        emoticon,
        shortcode: emoticon.shortcode,
        src: emoticon.src,
      };
    }
    return {
      kind: "foreign-mxc",
      mxcUrl: reactionKey,
    };
  }

  return {
    kind: "text",
    text: reactionKey,
  };
}

const REACTION_SHORTCODE_RE = /^(?::([A-Za-z0-9_+-]{1,64}):|([A-Za-z0-9_+-]{1,64}))$/;
const ASCII_WHITESPACE_TRIM_RE = /^[ \t\n\r\f]+|[ \t\n\r\f]+$/g;

export function sanitizeReactionShortcode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.replace(ASCII_WHITESPACE_TRIM_RE, "");
  const match = REACTION_SHORTCODE_RE.exec(trimmed);
  if (!match) return null;
  return `:${match[1] ?? match[2]}:`;
}

export function formatReactionLabel(
  reactionKey: string,
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>,
  t: TFunction,
  options?: { preferNativeShortcode?: boolean; fallbackShortcode?: string | null },
): string {
  const presentation = resolveReactionPresentation(reactionKey, roomEmoticonMap);
  switch (presentation.kind) {
    case "known-custom":
      return `:${presentation.shortcode}:`;
    case "foreign-mxc":
      return sanitizeReactionShortcode(options?.fallbackShortcode)
        ?? t("timeline.reactions.customEmoji", { defaultValue: "Custom emoji" });
    case "text":
      return options?.preferNativeShortcode
        ? reactionShortcode(presentation.text)
        : presentation.text;
  }
}
