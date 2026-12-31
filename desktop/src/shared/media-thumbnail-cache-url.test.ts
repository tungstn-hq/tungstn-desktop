import { describe, expect, it } from "vitest";
import {
  avatarThumbnailDimension,
  buildAvatarThumbnailCacheUrl,
  buildEmoticonThumbnailCacheUrl,
  buildMediaThumbnailCacheUrl,
  buildOriginalMediaCacheUrl,
  buildTimelineImagePreviewCacheUrl,
  isMxcUrl,
  scopedMediaUrl, scopedEmoticonUrl,
} from "./media-thumbnail-cache-url";
import { avatarCacheUrl } from "./avatar-cache";

function thumbnailParams(url: string): URLSearchParams {
  const parsed = new URL(url);
  expect(parsed.protocol).toBe("tungstn-media-cache:");
  expect(parsed.hostname).toBe("thumbnail");
  return parsed.searchParams;
}

function originalMediaParams(url: string): URLSearchParams {
  const parsed = new URL(url);
  expect(parsed.protocol).toBe("tungstn-media-playback:");
  expect(parsed.hostname).toBe("media");
  return parsed.searchParams;
}

describe("media thumbnail cache URLs", () => {
  it.each(["https://remote.example/image.gif", "blob:https://app.example/123", "data:image/png;base64,AA==",
    "tungstn-media-playback://media?clientId=other", "tungstn-media-download://local/file", "mxc://server/",
    "mxc://server/id?clientId=other", "mxc://user@server/id", "mxc://[invalid]/id", "mxc://server:65536/id"])(
    "leaves untrusted media sources inert (%s)", (source) => {
      expect(scopedMediaUrl("current", source)).toBeUndefined();
      expect(avatarCacheUrl(source, { clientId: "current", thumbnail: true })).toBe("");
    },
  );
  it("renders verified local emoji only in the owning account", () => {
    const hash = "base64:" + "A".repeat(43) + "=";
    const params = new URLSearchParams({ clientId: "alice", roomId: "!room:test", sha256: hash });
    const local = `tungstn-media-playback://emoji?${params}`;
    expect(scopedEmoticonUrl("alice", local)).toBe(local);
    expect(scopedEmoticonUrl("bob", local)).toBeUndefined();
    expect(scopedMediaUrl("alice", local)).toBeUndefined();
    const emoticonMxcUrl = scopedEmoticonUrl("alice", "mxc://test/image");
    expect(emoticonMxcUrl).toBe(
      buildOriginalMediaCacheUrl({ clientId: "alice", purpose: "emoticon", source: "mxc://test/image" }),
    );
    expect(originalMediaParams(emoticonMxcUrl!).get("purpose")).toBe("emoticon");
    expect(originalMediaParams(scopedMediaUrl("alice", "mxc://test/image")!).has("purpose")).toBe(false);
  });
  it("scopes IPv6 MXC servers to the requested account", () => {
    const source = "mxc://[2001:db8::1]:8448/media_123";
    expect(scopedMediaUrl(null, source)).toBeUndefined();
    expect(originalMediaParams(scopedMediaUrl("work", source)!).get("clientId")).toBe("work");
  });
  it("recognizes Matrix content URLs", () => {
    expect(isMxcUrl("mxc://matrix.example.org/abc123")).toBe(true);
    expect(isMxcUrl("https://matrix.example.org/abc123")).toBe(false);
    expect(isMxcUrl(null)).toBe(false);
  });

  it("builds timeline thumbnail URLs with normalized image mime types", () => {
    const params = thumbnailParams(buildMediaThumbnailCacheUrl({
      clientId: "@alice:matrix.example.org",
      height: 600,
      method: "scale",
      mimeType: "Image/PNG; charset=binary",
      purpose: "timeline-image-preview",
      source: "mxc://matrix.example.org/image",
      width: 800,
    }));

    expect(params.get("clientId")).toBe("@alice:matrix.example.org");
    expect(params.get("source")).toBe("mxc://matrix.example.org/image");
    expect(params.get("originalSource")).toBe("mxc://matrix.example.org/image");
    expect(params.get("purpose")).toBe("timeline-image-preview");
    expect(params.get("method")).toBe("scale");
    expect(params.get("width")).toBe("800");
    expect(params.get("height")).toBe("600");
    expect(params.get("mimeType")).toBe("image/png");
  });

  it("builds encrypted-source thumbnail URLs without exposing the source JSON", () => {
    const params = thumbnailParams(buildMediaThumbnailCacheUrl({
      clientId: "@alice:matrix.example.org",
      encryptedSourceToken: "a".repeat(64),
      height: 600,
      method: "scale",
      mimeType: "application/json",
      purpose: "timeline-image-preview",
      width: 800,
    }));

    expect(params.get("encryptedSourceToken")).toBe("a".repeat(64));
    expect(params.has("source")).toBe(false);
    expect(params.has("originalSource")).toBe(false);
    expect(params.has("mimeType")).toBe(false);
  });

  it("builds timeline image preview URLs through the shared helper", () => {
    const url = buildTimelineImagePreviewCacheUrl({
      animated: true,
      clientId: "@alice:matrix.example.org",
      height: 96,
      source: "mxc://matrix.example.org/custom-emoji",
      width: 96,
    });

    expect(url).not.toBeNull();
    const params = thumbnailParams(url!);
    expect(params.get("animated")).toBe("true");
    expect(params.get("clientId")).toBe("@alice:matrix.example.org");
    expect(params.get("source")).toBe("mxc://matrix.example.org/custom-emoji");
    expect(params.get("originalSource")).toBe("mxc://matrix.example.org/custom-emoji");
    expect(params.get("purpose")).toBe("timeline-image-preview");
    expect(params.get("method")).toBe("scale");
    expect(params.get("width")).toBe("96");
    expect(params.get("height")).toBe("96");
  });

  it("only builds timeline image previews for client-owned mxc sources", () => {
    expect(buildTimelineImagePreviewCacheUrl({
      clientId: null,
      height: 96,
      source: "mxc://matrix.example.org/custom-emoji",
      width: 96,
    })).toBeNull();
    expect(buildTimelineImagePreviewCacheUrl({
      clientId: "@alice:matrix.example.org",
      height: 96,
      source: "https://matrix.example.org/custom-emoji",
      width: 96,
    })).toBeNull();
  });

  it("builds original media URLs without thumbnail dimensions", () => {
    const url = buildOriginalMediaCacheUrl({
      clientId: "@alice:matrix.example.org",
      mimeType: "Image/WebP; charset=binary",
      source: "mxc://matrix.example.org/custom-emoji",
    });

    expect(url).not.toBeNull();
    const params = originalMediaParams(url!);
    expect(params.get("clientId")).toBe("@alice:matrix.example.org");
    expect(params.get("source")).toBe("mxc://matrix.example.org/custom-emoji");
    expect(params.get("mimeType")).toBe("image/webp");
    expect(params.has("width")).toBe(false);
    expect(params.has("height")).toBe(false);
  });

  it("marks animation-only original media requests explicitly", () => {
    const url = buildOriginalMediaCacheUrl({
      animatedOnly: true,
      clientId: "@alice:matrix.example.org",
      source: "mxc://matrix.example.org/avatar",
    });

    const params = originalMediaParams(url!);
    expect(params.get("animatedOnly")).toBe("true");
    expect(params.get("animationProbeVersion")).toBe("2");
  });

  it("only builds original media URLs for mxc sources", () => {
    expect(buildOriginalMediaCacheUrl({
      clientId: "@alice:matrix.example.org",
      source: "https://matrix.example.org/custom-emoji",
    })).toBeNull();
  });

  it("builds bucketed crop thumbnails for avatars", () => {
    const url = buildAvatarThumbnailCacheUrl({
      clientId: "@alice:matrix.example.org",
      size: "lg",
      source: "mxc://matrix.example.org/avatar",
    });

    expect(url).not.toBeNull();
    const params = thumbnailParams(url!);
    expect(params.get("animated")).toBe("false");
    expect(params.get("source")).toBe("mxc://matrix.example.org/avatar");
    expect(params.get("purpose")).toBe("avatar");
    expect(params.get("method")).toBe("crop");
    expect(params.get("width")).toBe("96");
    expect(params.get("height")).toBe("96");
  });

  it("only builds avatar thumbnails when client and mxc source are available", () => {
    expect(buildAvatarThumbnailCacheUrl({
      clientId: null,
      size: "md",
      source: "mxc://matrix.example.org/avatar",
    })).toBeNull();
    expect(buildAvatarThumbnailCacheUrl({
      clientId: "@alice:matrix.example.org",
      size: "md",
      source: "https://matrix.example.org/avatar",
    })).toBeNull();
  });

  it("builds emoticon thumbnail URLs with purpose=emoticon and method=scale", () => {
    const url = buildEmoticonThumbnailCacheUrl({
      animated: false,
      clientId: "@alice:matrix.example.org",
      height: 128,
      source: "mxc://matrix.example.org/custom-emoji",
      width: 128,
    });

    expect(url).not.toBeNull();
    const params = thumbnailParams(url!);
    expect(params.get("animated")).toBe("false");
    expect(params.get("clientId")).toBe("@alice:matrix.example.org");
    expect(params.get("source")).toBe("mxc://matrix.example.org/custom-emoji");
    expect(params.get("originalSource")).toBe("mxc://matrix.example.org/custom-emoji");
    expect(params.get("purpose")).toBe("emoticon");
    expect(params.get("method")).toBe("scale");
    expect(params.get("width")).toBe("128");
    expect(params.get("height")).toBe("128");

    expect(buildEmoticonThumbnailCacheUrl({
      clientId: null,
      height: 128,
      source: "mxc://matrix.example.org/custom-emoji",
      width: 128,
    })).toBeNull();
    expect(buildEmoticonThumbnailCacheUrl({
      clientId: "@alice:matrix.example.org",
      height: 128,
      source: "https://matrix.example.org/custom-emoji",
      width: 128,
    })).toBeNull();
  });

  it("emits purpose=emoticon on original media URLs only when requested", () => {
    const emoticonUrl = buildOriginalMediaCacheUrl({
      clientId: "@alice:matrix.example.org",
      purpose: "emoticon",
      source: "mxc://matrix.example.org/custom-emoji",
    });
    expect(emoticonUrl).not.toBeNull();
    expect(originalMediaParams(emoticonUrl!).get("purpose")).toBe("emoticon");

    const defaultUrl = buildOriginalMediaCacheUrl({
      clientId: "@alice:matrix.example.org",
      source: "mxc://matrix.example.org/custom-emoji",
    });
    expect(defaultUrl).not.toBeNull();
    expect(originalMediaParams(defaultUrl!).has("purpose")).toBe(false);
  });

  it("groups avatar sizes into stable cache buckets", () => {
    expect(avatarThumbnailDimension("xs")).toBe(64);
    expect(avatarThumbnailDimension("md")).toBe(96);
    expect(avatarThumbnailDimension("xl")).toBe(160);
    expect(avatarThumbnailDimension("6xl")).toBe(320);
  });
});
