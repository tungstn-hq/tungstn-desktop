// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canNativeAudioPlay,
  getImageTypeLabel,
  getRemoteImageType,
  isSendQueueLocalMediaUrl,
  mayThumbnailAnimate,
  mayUnknownMediaAnimate,
  shouldTreatImageAsAnimated,
} from "./media-classification";

const originalCanPlayType = HTMLMediaElement.prototype.canPlayType;

afterEach(() => {
  HTMLMediaElement.prototype.canPlayType = originalCanPlayType;
});

describe("media classification", () => {
  it("detects remote GIF and WEBP image labels from MIME type or URL", () => {
    expect(getImageTypeLabel("https://example.test/image", "image/gif")).toBe("GIF");
    expect(getImageTypeLabel("https://example.test/image", "image/webp")).toBe("WEBP");
    expect(getRemoteImageType("https://example.test/path/photo.GIF")).toBe("GIF");
    expect(getRemoteImageType("https://example.test/path/photo.webp?size=small")).toBe("WEBP");
  });

  it("treats explicit image animation metadata as authoritative", () => {
    expect(shouldTreatImageAsAnimated({
      isAnimated: false,
      mimeType: "image/gif",
      url: "https://example.test/a.gif",
    })).toBe(false);
    expect(shouldTreatImageAsAnimated({
      isAnimated: true,
      mimeType: "image/png",
      url: "https://example.test/a.png",
    })).toBe(true);
  });

  it("detects animated image sources when MIME type is missing", () => {
    expect(shouldTreatImageAsAnimated({
      mimeType: null,
      url: "https://example.test/a.gif",
    })).toBe(true);
    expect(mayThumbnailAnimate({
      mimeType: null,
      url: "https://example.test/a.webp",
    })).toBe(true);
    expect(mayThumbnailAnimate({
      mimeType: "image/jpeg",
      url: "https://example.test/a.webp",
    })).toBe(false);
  });

  it("distinguishes known-static MIME types from potentially animated unknown/sticker/emoticon media", () => {
    expect(mayUnknownMediaAnimate(null)).toBe(true);
    expect(mayUnknownMediaAnimate(undefined)).toBe(true);
    expect(mayUnknownMediaAnimate("image/gif")).toBe(true);
    expect(mayUnknownMediaAnimate("image/webp")).toBe(true);
    expect(mayUnknownMediaAnimate("image/apng")).toBe(true);
    expect(mayUnknownMediaAnimate("image/png")).toBe(false);
    expect(mayUnknownMediaAnimate("image/jpeg")).toBe(false);
    expect(mayUnknownMediaAnimate("image/bmp")).toBe(false);
    expect(mayUnknownMediaAnimate("image/tiff")).toBe(false);
  });

  it("detects local send queue media URLs", () => {
    expect(isSendQueueLocalMediaUrl("mxc://send-queue.localhost/media")).toBe(true);
    expect(isSendQueueLocalMediaUrl("mxc://matrix.example/media")).toBe(false);
  });

  it("checks native audio capability by MIME type and filename extension", () => {
    HTMLMediaElement.prototype.canPlayType = vi.fn((candidate: string) => (
      candidate === "audio/mpeg" ? "probably" : ""
    ));

    expect(canNativeAudioPlay("clip.bin", "audio/mpeg")).toBe(true);
    expect(canNativeAudioPlay("clip.mp3", null)).toBe(true);
    expect(canNativeAudioPlay("clip.bin", "application/octet-stream")).toBe(false);
  });
});
