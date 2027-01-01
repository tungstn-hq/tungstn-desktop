// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMOJI_MART_FREQUENT_CHANGED_EVENT,
  getEmojiMartFrequentQuickReactions,
  getEmojiMartFrequentReactionKeys,
  reactionShortcode,
  recordEmojiMartFrequentReaction,
} from "./emoji-mart-frequent";
import type { RenderedEmoticon } from "./emoticons/emoticon-rendering";

describe("emoji-mart frequent reactions", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("uses Emoji Mart's default frequent emoji order before usage is stored", () => {
    expect(getEmojiMartFrequentReactionKeys({
      roomEmoticonMap: new Map(),
    })).toEqual(["👍", "😀", "😘"]);
  });

  it("resolves Matrix emoji presentation variants to readable shortcodes", () => {
    expect(reactionShortcode("👍")).toBe(":thumbsup:");
    expect(reactionShortcode("👍\uFE0F")).toBe(":thumbsup:");
    expect(reactionShortcode("👍🏽")).toBe(":thumbsup:");
    expect(reactionShortcode("❤")).toBe(":heart:");
    expect(reactionShortcode("❤️")).toBe(":heart:");
    expect(reactionShortcode("👩‍💻")).toBe(":female-technologist:");
    expect(reactionShortcode(":blobcat:")).toBe(":blobcat:");
    expect(reactionShortcode("party!")).toBe("party!");
  });

  it("sorts stored native emoji by Emoji Mart frequency scores", () => {
    window.localStorage.setItem("emoji-mart.frequently", JSON.stringify({
      heart: 2,
      joy: 8,
      grinning: 8,
    }));

    expect(getEmojiMartFrequentReactionKeys({
      roomEmoticonMap: new Map(),
    })).toEqual(["😀", "😂", "❤️"]);
  });

  it("does not rank Emoji Mart's default seed scores as real usage", () => {
    window.localStorage.setItem("emoji-mart.last", JSON.stringify("dotted_line_face"));
    window.localStorage.setItem("emoji-mart.frequently", JSON.stringify({
      "+1": 8,
      grinning: 7,
      kissing_heart: 6,
      heart_eyes: 5,
      laughing: 4,
      stuck_out_tongue_winking_eye: 3,
      sweat_smile: 2,
      joy: 1,
      dotted_line_face: 4,
    }));

    expect(getEmojiMartFrequentReactionKeys({
      roomEmoticonMap: new Map(),
    })).toEqual(["🫥", "👍", "😀"]);
  });

  it("resolves available custom emoji from Emoji Mart's frequent list", () => {
    window.localStorage.setItem("emoji-mart.frequently", JSON.stringify({
      "room-blobcat": 9,
      joy: 4,
    }));

    expect(getEmojiMartFrequentReactionKeys({
      roomEmoticonMap: new Map([["blobcat", {}]]),
    })).toEqual([":blobcat:", "😂", "👍"]);
  });

  it("skips custom emoji that are not available in the current room", () => {
    window.localStorage.setItem("emoji-mart.frequently", JSON.stringify({
      "room-blobcat": 9,
      joy: 4,
    }));

    expect(getEmojiMartFrequentReactionKeys({
      roomEmoticonMap: new Map(),
    })).toEqual(["😂", "👍", "😀"]);
  });

  it("records quick reaction usage in Emoji Mart's storage format", () => {
    const listener = vi.fn();
    window.addEventListener(EMOJI_MART_FREQUENT_CHANGED_EVENT, listener);

    recordEmojiMartFrequentReaction("😀");
    recordEmojiMartFrequentReaction(":blobcat:");

    expect(JSON.parse(window.localStorage.getItem("emoji-mart.frequently") ?? "{}")).toMatchObject({
      grinning: 1,
      "room-blobcat": 1,
    });
    expect(JSON.parse(window.localStorage.getItem("emoji-mart.last") ?? "null")).toBe("room-blobcat");
    expect(listener).toHaveBeenCalledTimes(2);

    window.removeEventListener(EMOJI_MART_FREQUENT_CHANGED_EVENT, listener);
  });

  it("resolves quick reactions to portable mxc:// wire keys while keeping shortcode labels and frequent tokens", () => {
    window.localStorage.setItem("emoji-mart.frequently", JSON.stringify({
      "room-blobcat": 9,
      "room-fallback": 7,
      "room-nonmxc": 5,
      joy: 4,
    }));

    const roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon> = new Map([
      ["blobcat", {
        shortcode: "blobcat",
        src: "mxc://example.org/original",
        portableMxcUrl: "mxc://example.org/portable",
        mxcUrls: ["mxc://example.org/original", "mxc://example.org/portable"],
        emojiId: "te_blobcat",
        sha256: null,
        hasLocalVerifiedCopy: false,
      }],
      ["fallback", {
        shortcode: "fallback",
        src: "mxc://example.org/fallback",
        emojiId: null,
        sha256: null,
        hasLocalVerifiedCopy: false,
      }],
      ["nonmxc", {
        shortcode: "nonmxc",
        src: "https://example.org/nonmxc.webp",
        portableMxcUrl: null,
        mxcUrls: [],
        emojiId: null,
        sha256: null,
        hasLocalVerifiedCopy: false,
      }],
    ]);

    expect(getEmojiMartFrequentQuickReactions({
      limit: 4,
      roomEmoticonMap,
    })).toEqual([
      { wireKey: "mxc://example.org/portable", frequentToken: ":blobcat:", label: ":blobcat:", shortcode: ":blobcat:" },
      { wireKey: "mxc://example.org/fallback", frequentToken: ":fallback:", label: ":fallback:", shortcode: ":fallback:" },
      { wireKey: ":nonmxc:", frequentToken: ":nonmxc:", label: ":nonmxc:" },
      { wireKey: "😂", frequentToken: "😂", label: "😂" },
    ]);

    // Legacy composer autocomplete helper stays on :shortcode: tokens.
    expect(getEmojiMartFrequentReactionKeys({
      limit: 2,
      roomEmoticonMap,
    })).toEqual([":blobcat:", ":fallback:"]);
  });

  it("reverse-maps known mxc:// reaction keys to room-<shortcode> when recording frequency and ignores foreign mxc:// keys", () => {
    const roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon> = new Map([
      ["blobcat", {
        shortcode: "blobcat",
        src: "mxc://example.org/blobcat",
        mxcUrls: ["mxc://example.org/blobcat", "mxc://example.org/blobcat-repair"],
        emojiId: "te_blobcat",
        sha256: null,
        hasLocalVerifiedCopy: false,
      }],
    ]);

    recordEmojiMartFrequentReaction("mxc://example.org/blobcat-repair", roomEmoticonMap);
    recordEmojiMartFrequentReaction("mxc://foreign.example/unknown", roomEmoticonMap);

    expect(JSON.parse(window.localStorage.getItem("emoji-mart.frequently") ?? "{}")).toEqual({
      "room-blobcat": 1,
    });
    expect(JSON.parse(window.localStorage.getItem("emoji-mart.last") ?? "null")).toBe("room-blobcat");
  });
});
