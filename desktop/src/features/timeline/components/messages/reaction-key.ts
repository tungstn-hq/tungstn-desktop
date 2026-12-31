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

export function formatReactionLabel(
  reactionKey: string,
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>,
  t: TFunction,
  options?: { preferNativeShortcode?: boolean },
): string {
  const presentation = resolveReactionPresentation(reactionKey, roomEmoticonMap);
  switch (presentation.kind) {
    case "known-custom":
      return `:${presentation.shortcode}:`;
    case "foreign-mxc":
      return t("timeline.reactions.customEmoji", { defaultValue: "Custom emoji" });
    case "text":
      return options?.preferNativeShortcode
        ? reactionShortcode(presentation.text)
        : presentation.text;
  }
}
