import { describe, expect, it } from "vitest";
import { EmoticonUsage, type Emoticon, type EmoticonPack } from "@/core/types";
import {
  buildEffectiveEmoticonEntries,
  buildEffectiveEmoticonMap,
  buildEffectiveEmoticonPacks,
  buildEffectiveRoomEmoticonState,
  deriveRoomEmoticonHealth,
  resolveEmoticonUsage,
  selectOriginalEmoticonUrl,
  selectPreferredEmoticonUrl,
  supportsEmojiUsage,
  supportsStickerUsage,
} from "./room-emoticon-utils";

function makeEmoticon(emoticon: Pick<Emoticon, "shortcode" | "url" | "display_name" | "body" | "usage">): Emoticon {
  return {
    ...emoticon,
    image: {
      key: emoticon.shortcode,
      url: emoticon.url,
      display_name: emoticon.display_name,
      body: emoticon.body,
    },
    emoji_id: null,
    pack_ref: null,
    sha256: null,
    mime: null,
    width: null,
    height: null,
    repair_url: null,
    repair_mirrors: [],
    local_url: null,
    has_local_verified_copy: false,
    last_fetch_failed_at: null,
    last_validated_at: null,
    last_validated_url: null,
    last_request_opened_at: null,
    last_request_claimed_at: null,
    last_repair_published_at: null,
    bad_candidate_urls: [],
    bad_publishers: [],
    missing_sidecar: false,
  };
}

function makePack(id: string, usage: typeof EmoticonUsage[keyof typeof EmoticonUsage], emoticons: EmoticonPack["emoticons"]): EmoticonPack {
  return {
    id,
    state_key: id,
    name: id,
    avatar_url: null,
    usage,
    emoticons,
    image_pack: {
      id,
      state_key: id,
      display_name: id,
      avatar_url: null,
      usage,
      images: emoticons.map((emoticon) => emoticon.image),
    },
  };
}

describe("room-emoticon-utils", () => {
  it("prefers room shortcode collisions over account packs", () => {
    const roomPack = makePack("room", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "blobcat", url: "https://room/blobcat.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    const accountPack = makePack("account", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "blobcat", url: "https://account/blobcat.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
      makeEmoticon({ shortcode: "party", url: "https://account/party.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);

    const packs = buildEffectiveEmoticonPacks([roomPack], [accountPack]);
    const map = buildEffectiveEmoticonMap([roomPack], [accountPack]);
    const entries = buildEffectiveEmoticonEntries([roomPack], [accountPack]);

    expect(packs).toHaveLength(2);
    expect(packs[0]?.emoticons.map((emote) => emote.shortcode)).toEqual(["blobcat"]);
    expect(packs[1]?.emoticons.map((emote) => emote.shortcode)).toEqual(["party"]);
    expect(map.get("blobcat")).toBe("https://room/blobcat.webp");
    expect(map.get("party")).toBe("https://account/party.webp");
    expect(entries.map((entry) => `${entry.source}:${entry.emoticon.shortcode}`)).toEqual([
      "room:blobcat",
      "account:party",
    ]);
  });

  it("applies Room > Space > Account precedence across effective packs, map, and state", () => {
    const roomPack = makePack("room", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "shared", url: "https://room/shared.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    const spacePack = makePack("space", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "shared", url: "https://space/shared.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
      makeEmoticon({ shortcode: "space_only", url: "https://space/only.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    const accountPack = makePack("account", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "shared", url: "https://account/shared.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
      makeEmoticon({ shortcode: "space_only", url: "https://account/space.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
      makeEmoticon({ shortcode: "account_only", url: "https://account/only.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);

    const state = buildEffectiveRoomEmoticonState([roomPack], [accountPack], [spacePack]);

    expect(state.map.get("shared")).toBe("https://room/shared.webp");
    expect(state.map.get("space_only")).toBe("https://space/only.webp");
    expect(state.map.get("account_only")).toBe("https://account/only.webp");
    expect(state.entries.map((entry) => `${entry.source}:${entry.emoticon.shortcode}`)).toEqual([
      "room:shared",
      "space:space_only",
      "account:account_only",
    ]);
  });

  it("resolves inherited usage from the pack", () => {
    expect(resolveEmoticonUsage(EmoticonUsage.Sticker, EmoticonUsage.Inherit)).toBe(EmoticonUsage.Sticker);
    expect(resolveEmoticonUsage(EmoticonUsage.Emoji, EmoticonUsage.All)).toBe(EmoticonUsage.Emoji);
    expect(supportsEmojiUsage(EmoticonUsage.All)).toBe(true);
    expect(supportsEmojiUsage(EmoticonUsage.Sticker)).toBe(false);
    expect(supportsStickerUsage(EmoticonUsage.All)).toBe(true);
    expect(supportsStickerUsage(EmoticonUsage.Emoji)).toBe(false);
  });

  it("builds one effective state for emoji and sticker consumers", () => {
    const roomPack = makePack("room", EmoticonUsage.All, [
      makeEmoticon({ shortcode: "blobcat", url: "https://room/blobcat.webp", display_name: "Blobcat", body: null, usage: EmoticonUsage.Inherit }),
    ]);
    const accountPack = makePack("account", EmoticonUsage.Sticker, [
      makeEmoticon({ shortcode: "party", url: "https://account/party.webp", display_name: "Party", body: null, usage: EmoticonUsage.Inherit }),
    ]);

    const state = buildEffectiveRoomEmoticonState([roomPack], [accountPack]);

    expect(state.packs).toHaveLength(2);
    expect(state.entries).toHaveLength(2);
    expect(state.emojiEntries.map((entry) => entry.emoticon.shortcode)).toEqual(["blobcat"]);
    expect(state.stickerEntries.map((entry) => entry.emoticon.shortcode)).toEqual(["blobcat", "party"]);
    expect(state.customMediaResults.map((result) => result.id)).toEqual(["custom:blobcat", "custom:party"]);
    expect(state.map.get("blobcat")).toBe("https://room/blobcat.webp");
  });

  it("derives cached and repair-requested health from metadata and local diagnostics", () => {
    const emoticon = makeEmoticon({
      shortcode: "blobcat",
      url: "https://room/blobcat.webp",
      display_name: "Blobcat",
      body: null,
      usage: EmoticonUsage.Inherit,
    });
    emoticon.emoji_id = "te_blobcat";
    emoticon.sha256 = "base64:test";
    emoticon.has_local_verified_copy = true;

    expect(deriveRoomEmoticonHealth({ emoticon })).toBe("Cached");
    expect(deriveRoomEmoticonHealth({ emoticon, hasActiveRepairRequest: true })).toBe("RepairRequested");
  });

  it("avoids previously failed candidate urls when a fallback exists", () => {
    const emoticon = makeEmoticon({
      shortcode: "blobcat",
      url: "https://room/blobcat.webp",
      display_name: "Blobcat",
      body: null,
      usage: EmoticonUsage.Inherit,
    });
    emoticon.repair_url = "https://repair/blobcat.webp";
    emoticon.last_validated_url = "https://room/blobcat.webp";
    emoticon.bad_candidate_urls = ["https://room/blobcat.webp"];

    expect(selectPreferredEmoticonUrl(emoticon)).toBe("https://repair/blobcat.webp");
  });

  it("selects the original image-pack url for send and timeline rendering", () => {
    const emoticon = makeEmoticon({
      shortcode: "blobcat",
      url: "https://repair/blobcat-static.webp",
      display_name: "Blobcat",
      body: null,
      usage: EmoticonUsage.Inherit,
    });
    emoticon.image.url = "https://room/blobcat-animated.webp";
    emoticon.local_url = "file:///tmp/blobcat.webp";
    emoticon.repair_url = "https://repair/blobcat-static.webp";

    expect(selectOriginalEmoticonUrl(emoticon)).toBe("https://room/blobcat-animated.webp");
    expect(selectPreferredEmoticonUrl(emoticon)).toBe("file:///tmp/blobcat.webp");
  });

  it("preserves backend pack and emoticon order through effective entries and packs", () => {
    const zetaPack = makePack("zeta", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "z_one", url: "https://room/z.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
      makeEmoticon({ shortcode: "a_two", url: "https://room/a.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    const alphaPack = makePack("alpha", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "m_three", url: "https://room/m.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);

    const packs = buildEffectiveEmoticonPacks([zetaPack, alphaPack], []);
    const entries = buildEffectiveEmoticonEntries([zetaPack, alphaPack], []);

    expect(packs.map((pack) => pack.id)).toEqual(["zeta", "alpha"]);
    expect(packs[0]?.emoticons.map((item) => item.shortcode)).toEqual(["z_one", "a_two"]);
    expect(entries.map((entry) => entry.emoticon.shortcode)).toEqual(["z_one", "a_two", "m_three"]);
  });
});
