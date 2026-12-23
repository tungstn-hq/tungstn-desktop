import { describe, expect, it } from "vitest";
import {
  resolveCachedImagePreviewUrl,
  resolveImagePreviewDisplayUrl,
  resolveOriginalVideoUrl,
  shouldRequestTimelineThumbnail,
} from "./media-preview-urls";

function params(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

describe("media preview URLs", () => {
  it("requests a timeline thumbnail when the event thumbnail is an MXC source", () => {
    expect(shouldRequestTimelineThumbnail({
      height: 200,
      size: 1,
      target: { width: 800, height: 600 },
      thumbnailUrl: "mxc://server/thumb",
      width: 200,
    })).toBe(true);
  });

  it("skips timeline thumbnail generation for small images without MXC thumbnails", () => {
    expect(shouldRequestTimelineThumbnail({
      height: 200,
      size: 10_000,
      target: { width: 800, height: 600 },
      thumbnailUrl: null,
      width: 200,
    })).toBe(false);
  });

  it("builds encrypted source thumbnail cache URLs from registered tokens", () => {
    const url = resolveCachedImagePreviewUrl({
      clientId: "client-a",
      encryptedSourceToken: "token-a",
      height: 900,
      mimeType: "image/png",
      previewMedia: true,
      sourceJson: "{\"url\":\"mxc://server/file\"}",
      url: "mxc://server/file",
      width: 1200,
    });

    expect(url).toEqual(expect.stringContaining("tungstn-media-cache://thumbnail?"));
    expect(params(url!).get("clientId")).toBe("client-a");
    expect(params(url!).get("encryptedSourceToken")).toBe("token-a");
    expect(params(url!).get("purpose")).toBe("timeline-image-preview");
    expect(params(url!).get("mimeType")).toBe("image/png");
    expect(params(url!).get("source")).toBeNull();
  });

  it("prefers an MXC thumbnail source when building image preview cache URLs", () => {
    const url = resolveCachedImagePreviewUrl({
      clientId: "client-a",
      height: 900,
      mimeType: "image/png",
      previewMedia: true,
      thumbnailMimeType: "image/jpeg",
      thumbnailUrl: "mxc://server/thumb",
      url: "mxc://server/original",
      width: 1200,
    });

    expect(url).toEqual(expect.stringContaining("tungstn-media-cache://thumbnail?"));
    expect(params(url!).get("source")).toBe("mxc://server/thumb");
    expect(params(url!).get("originalSource")).toBe("mxc://server/original");
    expect(params(url!).get("mimeType")).toBe("image/jpeg");
  });

  it("does not cache non-preview image URLs", () => {
    expect(resolveCachedImagePreviewUrl({
      clientId: "client-a",
      height: 900,
      mimeType: "image/png",
      previewMedia: false,
      url: "mxc://server/original",
      width: 1200,
    })).toBeNull();
  });

  it("keeps cached previews unless that cached URL already failed", () => {
    expect(resolveImagePreviewDisplayUrl({
      cachedThumbnailUrl: "tungstn-media-cache://thumbnail?source=a",
      clientId: "client-a",
      failedImageUrls: [],
      thumbnailUrl: "mxc://server/thumb",
    })).toEqual({
      previewImageUrl: "tungstn-media-cache://thumbnail?source=a",
      useCachedThumbnailPreview: true,
    });

    expect(resolveImagePreviewDisplayUrl({
      cachedThumbnailUrl: "tungstn-media-cache://thumbnail?source=a",
      clientId: "client-a",
      failedImageUrls: ["tungstn-media-cache://thumbnail?source=a"],
      thumbnailUrl: "mxc://server/thumb",
    })).toEqual({
      previewImageUrl: null,
      useCachedThumbnailPreview: false,
    });
  });

  it("leaves unscoped thumbnails inert", () => {
    expect(resolveImagePreviewDisplayUrl({
      cachedThumbnailUrl: null,
      clientId: null,
      failedImageUrls: [],
      thumbnailUrl: "https://example.test/thumb.jpg",
    })).toEqual({
      previewImageUrl: null,
      useCachedThumbnailPreview: false,
    });
  });

  it("builds original video playback cache URLs for ready MXC media", () => {
    const url = resolveOriginalVideoUrl({
      clientId: "client-a",
      downloadStatusReady: true,
      isLocalSendQueueUrl: false,
      mimeType: "video/mp4",
      url: "mxc://server/video",
    });

    expect(url).toEqual(expect.stringContaining("tungstn-media-playback://media?"));
    expect(params(url!).get("source")).toBe("mxc://server/video");
    expect(params(url!).get("clientId")).toBe("client-a");
    expect(params(url!).get("mimeType")).toBe("video/mp4");
  });

  it("does not resolve remote video URLs before status is ready or while encrypted media is used", () => {
    expect(resolveOriginalVideoUrl({
      downloadStatusReady: false,
      isLocalSendQueueUrl: false,
      sourceJson: null,
      url: "mxc://server/video",
    })).toBeNull();

    expect(resolveOriginalVideoUrl({
      downloadStatusReady: true,
      isLocalSendQueueUrl: false,
      sourceJson: "{\"url\":\"mxc://server/video\"}",
      url: "mxc://server/video",
    })).toBeNull();
  });
});
