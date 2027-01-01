import { describe, expect, it } from "vitest";
import { EmoticonUsage, type Emoticon, type EmoticonPack } from "@/core/types";
import {
  buildEffectiveRoomEmoticonMap,
  buildEffectiveRoomEmoticonRenderMap,
  findRoomEmoticonByMxcUrl,
  renderTextWithEmoticonsToHtml,
  type RenderedEmoticon,
} from "./emoticon-rendering";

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

describe("emoticon-rendering", () => {
  it("renders merged room and account emoji with room precedence", () => {
    const roomPack = makePack("room", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "blobcat", url: "https://room/blobcat.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    const accountPack = makePack("account", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "blobcat", url: "https://account/blobcat.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
      makeEmoticon({ shortcode: "party", url: "https://account/party.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);

    const map = buildEffectiveRoomEmoticonMap([roomPack], [accountPack]);
    const renderMap = buildEffectiveRoomEmoticonRenderMap([roomPack], [accountPack]);
    const html = renderTextWithEmoticonsToHtml("hi :blobcat: and :party:", renderMap);

    expect(map.get("blobcat")).toBe("https://room/blobcat.webp");
    expect(html).toContain('src="https://room/blobcat.webp"');
    expect(html).toContain('src="https://account/party.webp"');
    expect(html).not.toContain('src="https://account/blobcat.webp"');
  });

  it("renders timeline emoji from the original image-pack url", () => {
    const roomPack = makePack("room", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "blobcat", url: "https://repair/blobcat-static.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    roomPack.emoticons[0]!.image.url = "https://room/blobcat-animated.webp";
    roomPack.emoticons[0]!.emoji_id = "te_blobcat";
    roomPack.emoticons[0]!.sha256 = "base64:test";
    roomPack.emoticons[0]!.repair_url = "https://repair/blobcat.webp";
    roomPack.emoticons[0]!.local_url = "file:///tmp/blobcat.webp";
    roomPack.emoticons[0]!.has_local_verified_copy = true;

    const renderMap = buildEffectiveRoomEmoticonRenderMap([roomPack]);
    const html = renderTextWithEmoticonsToHtml(":blobcat:", renderMap);

    expect(html).toContain('src="https://room/blobcat-animated.webp"');
    expect(html).toContain('data-has-local-verified-copy="true"');
  });

  it("keeps original image-pack urls even when preferred candidates are marked bad", () => {
    const roomPack = makePack("room", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "blobcat", url: "https://repair/blobcat.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    roomPack.emoticons[0]!.image.url = "https://room/blobcat-animated.webp";
    roomPack.emoticons[0]!.repair_url = "https://repair/blobcat.webp";
    roomPack.emoticons[0]!.last_validated_url = "https://room/blobcat.webp";
    roomPack.emoticons[0]!.bad_candidate_urls = ["https://room/blobcat.webp"];

    const renderMap = buildEffectiveRoomEmoticonRenderMap([roomPack]);

    expect(renderMap.get("blobcat")?.src).toBe("https://room/blobcat-animated.webp");
  });

  it("populates portableMxcUrl and deduplicated mxcUrls and resolves reverse MXC lookups", () => {
    const roomBlobcat = makeEmoticon({
      shortcode: "blobcat",
      url: "mxc://example.org/primary",
      display_name: null,
      body: null,
      usage: EmoticonUsage.Inherit,
    });
    roomBlobcat.image.url = "mxc://example.org/image-url";
    roomBlobcat.repair_url = "mxc://example.org/repair-url";
    roomBlobcat.bad_candidate_urls = ["mxc://example.org/image-url"];

    const accountBlobcat = makeEmoticon({
      shortcode: "accountcat",
      url: "mxc://example.org/repair-url",
      display_name: null,
      body: null,
      usage: EmoticonUsage.Inherit,
    });
    const nonMxc = makeEmoticon({
      shortcode: "legacy",
      url: "https://example.org/legacy.webp",
      display_name: null,
      body: null,
      usage: EmoticonUsage.Inherit,
    });

    const renderMap = buildEffectiveRoomEmoticonRenderMap(
      [makePack("room", EmoticonUsage.Emoji, [roomBlobcat, nonMxc])],
      [makePack("account", EmoticonUsage.Emoji, [accountBlobcat])],
    );

    expect(renderMap.get("blobcat")?.portableMxcUrl).toBe("mxc://example.org/primary");
    expect(renderMap.get("blobcat")?.mxcUrls).toEqual([
      "mxc://example.org/image-url",
      "mxc://example.org/primary",
      "mxc://example.org/repair-url",
    ]);
    expect(renderMap.get("legacy")?.portableMxcUrl).toBeNull();
    expect(renderMap.get("legacy")?.mxcUrls).toEqual([]);

    expect(findRoomEmoticonByMxcUrl(renderMap, "mxc://example.org/image-url")?.shortcode).toBe("blobcat");
    expect(findRoomEmoticonByMxcUrl(renderMap, "mxc://example.org/primary")?.shortcode).toBe("blobcat");
    // Room pack precedence beats account pack sharing the same repair MXC.
    expect(findRoomEmoticonByMxcUrl(renderMap, "mxc://example.org/repair-url")?.shortcode).toBe("blobcat");
    expect(findRoomEmoticonByMxcUrl(renderMap, "mxc://example.org/unknown")).toBeUndefined();
    expect(findRoomEmoticonByMxcUrl(renderMap, "https://example.org/legacy.webp")).toBeUndefined();
  });

  it("falls back to src when reverse-looking up minimal RenderedEmoticon fixtures", () => {
    const fixtureMap: ReadonlyMap<string, RenderedEmoticon> = new Map([
      ["wave", {
        shortcode: "wave",
        src: "mxc://example.org/wave",
        emojiId: "te_wave",
        sha256: null,
        hasLocalVerifiedCopy: false,
      }],
    ]);

    expect(findRoomEmoticonByMxcUrl(fixtureMap, "mxc://example.org/wave")?.shortcode).toBe("wave");
    expect(findRoomEmoticonByMxcUrl(fixtureMap, "mxc://example.org/other")).toBeUndefined();
  });

  it("renders merged room, space, and account emoji with Room > Space > Account precedence", () => {
    const roomPack = makePack("room", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "shared", url: "https://room/shared.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    const spacePack = makePack("space", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "shared", url: "https://space/shared.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
      makeEmoticon({ shortcode: "sp", url: "https://space/sp.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);
    const accountPack = makePack("account", EmoticonUsage.Emoji, [
      makeEmoticon({ shortcode: "sp", url: "https://account/sp.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
      makeEmoticon({ shortcode: "acct", url: "https://account/acct.webp", display_name: null, body: null, usage: EmoticonUsage.Inherit }),
    ]);

    const renderMap = buildEffectiveRoomEmoticonRenderMap([roomPack], [accountPack], [spacePack]);
    expect(renderMap.get("shared")?.src).toBe("https://room/shared.webp");
    expect(renderMap.get("sp")?.src).toBe("https://space/sp.webp");
    expect(renderMap.get("acct")?.src).toBe("https://account/acct.webp");
  });
});
