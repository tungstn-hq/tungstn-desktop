// @vitest-environment happy-dom
import { expectAccountMediaUrl } from "./media-message-test-harness";
import { createElement } from "react";
import { act } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CLIPBOARD_IMAGE_BYTES } from "@/core/platform/clipboard-image-error";
import {
  cleanupMediaRendererElectronApi,
  cleanupMediaRendererTestRoot,
  createMediaRendererTestRoot,
  emitMediaDownloadFinished,
  emitMediaDownloadProgress,
  flushPromises,
  installMediaRendererElectronApi,
  installObjectUrlMock,
  mockCopyMediaDownloadFile,
  mockDiscardResumableMediaDownload,
  mockFetchMedia,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockListResumableMediaDownloads,
  mockOpenMediaDownload,
  mockShowMediaDownload,
  mockStartMediaDownload,
  mockStartMediaDownloadDrag,
  mockWriteClipboardImage,
  resetMediaRendererMocks,
  restoreObjectUrlMock,
  selectContextMenuItem,
  type MediaRendererTestRoot,
  type ObjectUrlMockState,
} from "./media-message-test-harness";
import { VideoMessage } from "./media/video-message";
import { createMediaDownloadKey, mediaDownloadIdentity } from "./media/media-download-service";

describe("VideoMessage", () => {
  let testRoot: MediaRendererTestRoot;
  let objectUrlMock: ObjectUrlMockState;

  beforeEach(() => {
    testRoot = createMediaRendererTestRoot();
    resetMediaRendererMocks();
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa("video bytes"),
      mimeType: "application/octet-stream",
    });
    installMediaRendererElectronApi();
    objectUrlMock = installObjectUrlMock("blob:encrypted-video");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupMediaRendererTestRoot(testRoot);
    restoreObjectUrlMock(objectUrlMock);
    cleanupMediaRendererElectronApi();
  });

  it("renders plain MXC videos through app-local playback URLs", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "clip.mp4",
          clientId: "client-1",
          url: "mxc://example.org/video",
          mimeType: "video/mp4",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      const video = testRoot.container.querySelector<HTMLVideoElement>("video");
      const src = video?.getAttribute("src") ?? "";
      const parsed = new URL(src);
      expect(parsed.protocol).toBe("tungstn-media-playback:");
      expect(parsed.searchParams.get("source")).toBe("mxc://example.org/video");
      expect(parsed.searchParams.get("clientId")).toBe("client-1");
      expect(parsed.searchParams.get("mimeType")).toBe("video/mp4");
      expect(video?.hasAttribute("crossorigin")).toBe(false);
    });
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
  });

  it("renders videos inside a predetermined aspect-ratio frame", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          clientId: "client-1",
          body: "clip.mp4",
          url: "mxc://example/video",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      const frame = testRoot.container.querySelector<HTMLElement>("div[style]");
      const video = testRoot.container.querySelector<HTMLVideoElement>("video");
      expect(frame?.style.width).toBe("400px");
      expect(frame?.style.aspectRatio).toBe("400 / 225");
      expect(video?.getAttribute("width")).toBe("400");
      expect(video?.getAttribute("height")).toBe("225");
    });
  });

  it("passes video thumbnails as posters", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          clientId: "client-1",
          body: "clip.mp4",
          url: "mxc://example/video",
          thumbnailUrl: "mxc://example/video-thumb",
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      const video = testRoot.container.querySelector<HTMLVideoElement>("video");
      expectAccountMediaUrl(video?.getAttribute("poster"), "mxc://example/video-thumb");
    });
  });

  it("renders encrypted videos as Blob URLs using the event MIME type", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-video" } });

    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          clientId: "client-1",
          body: "secret.webm",
          url: "",
          sourceJson,
          mimeType: "video/webm",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      const video = testRoot.container.querySelector<HTMLVideoElement>("video");
      expect(video?.getAttribute("src")).toBe("blob:encrypted-video");
    });
    expect(mockFetchMediaSource).toHaveBeenCalledWith("client-1", sourceJson);
    const blob = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Blob | undefined;
    expect(blob?.type).toBe("video/webm");
  });

  it("uses saved video downloads for preview and file actions", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "clip.mp4",
      localUrl: "tungstn-media-download://local/clip",
      size: 4096,
    });

    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          clientId: "client-1",
          body: "clip.mp4",
          url: "mxc://example/video",
          thumbnailUrl: "mxc://example/video-thumb",
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      const video = testRoot.container.querySelector<HTMLVideoElement>("video");
      expect(video?.getAttribute("src")).toBe("tungstn-media-download://local/clip");
      expect(video?.getAttribute("poster")).toBeNull();
    });

    const open = testRoot.container.querySelector<HTMLButtonElement>("[data-video-download-action='true']");
    const showInFolder = testRoot.container.querySelector<HTMLButtonElement>("[data-video-show-in-folder='true']");
    expect(open).not.toBeNull();
    expect(showInFolder).not.toBeNull();

    await act(async () => {
      open?.click();
      await Promise.resolve();
    });
    await act(async () => {
      showInFolder?.click();
      await Promise.resolve();
    });

    const mediaKey = mockGetMediaDownloadStatus.mock.calls[0]?.[0];
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(mediaKey);
    expect(mockShowMediaDownload).toHaveBeenCalledWith(mediaKey);
  });

  it("shows streaming download progress and localized retryable errors on video messages", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "large.mp4",
          clientId: "client-1",
          url: "mxc://example.org/large-video",
          mimeType: "video/mp4",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const downloadBtn = await vi.waitFor(() => {
      const btn = testRoot.container.querySelector<HTMLButtonElement>("[data-video-download-action='true']");
      expect(btn).not.toBeNull();
      expect(btn?.disabled).toBe(false);
      return btn!;
    });

    await act(async () => {
      downloadBtn.click();
      await Promise.resolve();
    });
    await flushPromises();

    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 50_000_000,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey: req.mediaKey,
        phase: "downloading",
        totalBytes: 100_000_000,
      });
      await Promise.resolve();
    });

    expect(testRoot.container.querySelector("[data-file-download-progress='true']")?.getAttribute("aria-valuenow")).toBe("50");
    expect(testRoot.container.querySelector("[data-media-download-cancel='true']")).not.toBeNull();

    await act(async () => {
      emitMediaDownloadFinished({
        code: "integrity_mismatch",
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "large.mp4",
        mediaKey: req.mediaKey,
        message: "Downloaded file failed integrity verification.",
        state: "failed",
      });
      await Promise.resolve();
    });

    expect(testRoot.container.textContent).toContain("File verification failed. The download may be corrupted.");
    expect(testRoot.container.querySelector("[data-media-download-retry='true']")).not.toBeNull();
  });

  it("enables native file drag-out only for downloaded video messages", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "clip.mp4",
          clientId: "client-1",
          url: "mxc://example.org/video-not-downloaded",
          mimeType: "video/mp4",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    await vi.waitFor(() => expect(testRoot.container.querySelector("video")).not.toBeNull());

    expect(testRoot.container.querySelector("[data-media-download-draggable='true']")).toBeNull();
    const nonDownloadedDrag = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => {
      testRoot.container.querySelector("video")?.dispatchEvent(nonDownloadedDrag);
    });
    expect(nonDownloadedDrag.defaultPrevented).toBe(false);
    expect(mockStartMediaDownloadDrag).not.toHaveBeenCalled();

    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "clip.mp4",
      localUrl: "tungstn-media-download://local/video-drag",
      size: 4096,
    });
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "clip.mp4",
          clientId: "client-1",
          url: "mxc://example.org/video-downloaded",
          mimeType: "video/mp4",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const draggableContainer = await vi.waitFor(() => {
      const element = testRoot.container.querySelector<HTMLElement>("[data-media-download-draggable='true']");
      expect(element).not.toBeNull();
      return element!;
    });
    expect(draggableContainer.getAttribute("draggable")).toBe("true");

    const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
    const dragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => {
      draggableContainer.dispatchEvent(dragEvent);
    });
    expect(dragEvent.defaultPrevented).toBe(true);
    expect(mockStartMediaDownloadDrag).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey,
    });
  });

  it("falls back to FileMessage when <video> errors (e.g. 501 without Range) and recovers automatically once downloaded", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "oversized.mp4",
          clientId: "client-1",
          url: "mxc://example.org/oversized-video",
          mimeType: "video/mp4",
          size: 52_428_800,
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const video = await vi.waitFor(() => {
      const element = testRoot.container.querySelector<HTMLVideoElement>("video");
      expect(element).not.toBeNull();
      return element!;
    });
    expect(video.getAttribute("src")).toContain("tungstn-media-playback:");

    // Simulate 501 playback failure on <video>.
    await act(async () => {
      video.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(testRoot.container.querySelector("video")).toBeNull();
      expect(testRoot.container.textContent).toContain("oversized.mp4");
      expect(testRoot.container.textContent).toContain("50.0 MB");
      expect(testRoot.container.textContent).toContain("Download");
    });

    // Download via the fallback FileMessage card.
    const downloadButton = testRoot.container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(downloadButton?.disabled).toBe(false));
    await act(async () => {
      downloadButton?.click();
      await Promise.resolve();
    });
    await flushPromises();

    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
    expect(req).toBeDefined();

    // Once download completes with localUrl, VideoMessage automatically recovers the <video> player.
    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "oversized.mp4",
        localUrl: "tungstn-media-download://local/oversized",
        mediaKey: req.mediaKey,
        size: 52_428_800,
        state: "completed",
      });
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      const recoveredVideo = testRoot.container.querySelector<HTMLVideoElement>("video");
      expect(recoveredVideo).not.toBeNull();
      expect(recoveredVideo?.getAttribute("src")).toBe("tungstn-media-download://local/oversized");
    });
  });

  it("keeps video overlay visible and exposes Resume and Discard for hydrated resumable partials", async () => {
    const url = "mxc://example.org/resumable-video";
    const resolvedKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url }));
    mockListResumableMediaDownloads.mockResolvedValue([
      {
        bytesReceived: 1024,
        filename: "clip.mp4",
        mediaKey: resolvedKey,
        totalBytes: 4096,
        updatedAtMs: Date.now(),
      },
    ]);

    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "clip.mp4",
          clientId: "client-1",
          url,
          mimeType: "video/mp4",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const resumeBtn = await vi.waitFor(() => {
      const btn = testRoot.container.querySelector<HTMLButtonElement>("[data-video-download-action='true']");
      expect(btn?.getAttribute("aria-label")).toBe("Resume");
      return btn!;
    });
    const discardBtn = testRoot.container.querySelector<HTMLButtonElement>("[data-media-download-discard='true']");
    expect(discardBtn).not.toBeNull();
    expect(resumeBtn.closest("div")?.className).toContain("opacity-100");

    await act(async () => {
      discardBtn?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockDiscardResumableMediaDownload).toHaveBeenCalledWith({
      clientId: "client-1",
      mediaKey: resolvedKey,
    });
    await vi.waitFor(() => {
      expect(testRoot.container.querySelector("[data-media-download-discard='true']")).toBeNull();
      expect(
        testRoot.container.querySelector<HTMLButtonElement>("[data-video-download-action='true']")?.getAttribute("aria-label"),
      ).toBe("Download");
    });
  });

  it("exposes Copy file on downloaded videos and invalidates downloaded status on [missing]", async () => {
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "clip.mp4",
      localUrl: "tungstn-media-download://local/clip-copy",
      size: 4096,
    });

    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "clip.mp4",
          clientId: "client-1",
          url: "mxc://example.org/video-copy-file",
          mimeType: "video/mp4",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const copyFileBtn = await vi.waitFor(() => {
      const btn = testRoot.container.querySelector<HTMLButtonElement>("[data-video-copy-file='true']");
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(copyFileBtn.getAttribute("aria-label")).toBe("Copy file");

    const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
    await act(async () => {
      copyFileBtn.click();
      await Promise.resolve();
    });
    expect(mockCopyMediaDownloadFile).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey,
    });
    await vi.waitFor(() => {
      expect(copyFileBtn.getAttribute("aria-label")).toBe("Copied to clipboard");
    });

    mockCopyMediaDownloadFile.mockRejectedValueOnce(new Error("Error: [missing] Media download not found"));
    await act(async () => {
      copyFileBtn.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith("File is no longer available on disk.");
      expect(testRoot.container.querySelector("[data-video-copy-file='true']")).toBeNull();
      expect(
        testRoot.container.querySelector<HTMLButtonElement>("[data-video-download-action='true']")?.getAttribute("aria-label"),
      ).toBe("Download");
    });
  });

  it("captures a live PNG frame via canvas on same-origin blob encrypted videos after loadeddata", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-frame-video" } });
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const drawImage = vi.fn();
    const getContext = vi.fn(() => ({ drawImage }));
    const toBlob = vi.fn((callback: BlobCallback) => {
      callback(new Blob([pngBytes], { type: "image/png" }));
    });
    const originalGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
    const originalToBlob = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "toBlob");
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: getContext,
    });
    Object.defineProperty(HTMLCanvasElement.prototype, "toBlob", {
      configurable: true,
      value: toBlob,
    });
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    try {
      await act(async () => {
        testRoot.root.render(
          createElement(VideoMessage, {
            body: "secret.webm",
            clientId: "client-1",
            url: "",
            sourceJson,
            mimeType: "video/webm",
            thumbnailUrl: null,
            width: 640,
            height: 360,
            previewMedia: true,
          }),
        );
      });
      await flushPromises();

      const video = await vi.waitFor(() => {
        const element = testRoot.container.querySelector<HTMLVideoElement>("video");
        expect(element?.getAttribute("src")).toBe("blob:encrypted-video");
        return element!;
      });
      expect(testRoot.container.querySelector("[data-video-copy-frame='true']")).toBeNull();

      Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
      Object.defineProperty(video, "videoWidth", { configurable: true, value: 640 });
      Object.defineProperty(video, "videoHeight", { configurable: true, value: 360 });
      await act(async () => {
        video.dispatchEvent(new Event("loadeddata"));
        await Promise.resolve();
      });

      const copyFrameBtn = testRoot.container.querySelector<HTMLButtonElement>("[data-video-copy-frame='true']");
      expect(copyFrameBtn).not.toBeNull();
      expect(copyFrameBtn?.getAttribute("aria-label")).toBe("Copy frame");

      await act(async () => {
        copyFrameBtn?.click();
        await Promise.resolve();
      });
      await flushPromises();

      expect(getContext).toHaveBeenCalledExactlyOnceWith("2d");
      expect(drawImage).toHaveBeenCalledExactlyOnceWith(video, 0, 0);
      expect(toBlob).toHaveBeenCalledTimes(1);
      expect(mockWriteClipboardImage).toHaveBeenCalledTimes(1);
      expect(mockWriteClipboardImage.mock.calls[0]?.[0]).toEqual(pngBytes);
      expect(mockFetchMedia).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(copyFrameBtn?.getAttribute("aria-label")).toBe("Copied to clipboard");
      });

      // Oversized encoded PNG is rejected before writeClipboardImage.
      mockWriteClipboardImage.mockClear();
      toBlob.mockImplementationOnce((callback: BlobCallback) => {
        const oversizedBlob = new Blob([pngBytes], { type: "image/png" });
        Object.defineProperty(oversizedBlob, "size", { value: MAX_CLIPBOARD_IMAGE_BYTES + 1 });
        callback(oversizedBlob);
      });
      await act(async () => {
        copyFrameBtn?.click();
        await Promise.resolve();
      });
      await flushPromises();

      expect(mockWriteClipboardImage).not.toHaveBeenCalled();
      expect(toastErrorSpy).toHaveBeenCalledWith(
        "Image is too large to copy to the clipboard as PNG. Download it instead.",
      );
    } finally {
      if (originalGetContext) {
        Object.defineProperty(HTMLCanvasElement.prototype, "getContext", originalGetContext);
      } else {
        Reflect.deleteProperty(HTMLCanvasElement.prototype, "getContext");
      }
      if (originalToBlob) {
        Object.defineProperty(HTMLCanvasElement.prototype, "toBlob", originalToBlob);
      } else {
        Reflect.deleteProperty(HTMLCanvasElement.prototype, "toBlob");
      }
    }
  });

  it.each([
    {
      label: "tungstn-media-playback:",
      downloaded: false,
      url: "mxc://example.org/plain-video-with-thumb",
    },
    {
      label: "tungstn-media-download:",
      downloaded: true,
      url: "mxc://example.org/downloaded-video-with-thumb",
    },
  ])("copies MXC thumbnail via fetchMedia without touching canvas on $label videos", async ({
    downloaded,
    url,
  }) => {
    if (downloaded) {
      mockGetMediaDownloadStatus.mockResolvedValue({
        downloaded: true,
        downloadedAt: Date.now(),
        filename: "clip.mp4",
        localUrl: "tungstn-media-download://local/clip-thumb",
        size: 4096,
      });
    }
    const thumbPayload = "thumb-png-bytes";
    mockFetchMedia.mockResolvedValue({
      data: window.btoa(thumbPayload),
      mimeType: "image/png",
    });
    const getContext = vi.fn();
    const toBlob = vi.fn();
    const originalGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
    const originalToBlob = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "toBlob");
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: getContext,
    });
    Object.defineProperty(HTMLCanvasElement.prototype, "toBlob", {
      configurable: true,
      value: toBlob,
    });
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    try {
      await act(async () => {
        testRoot.root.render(
          createElement(VideoMessage, {
            body: "clip.mp4",
            clientId: "client-1",
            url,
            mimeType: "video/mp4",
            thumbnailUrl: "mxc://example.org/video-thumb",
            width: 640,
            height: 360,
            previewMedia: true,
          }),
        );
      });
      await flushPromises();

      const video = await vi.waitFor(() => {
        const element = testRoot.container.querySelector<HTMLVideoElement>("video");
        expect(element).not.toBeNull();
        return element!;
      });
      Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
      Object.defineProperty(video, "videoWidth", { configurable: true, value: 640 });
      Object.defineProperty(video, "videoHeight", { configurable: true, value: 360 });
      await act(async () => {
        video.dispatchEvent(new Event("loadeddata"));
        await Promise.resolve();
      });

      const copyFrameBtn = testRoot.container.querySelector<HTMLButtonElement>("[data-video-copy-frame='true']");
      expect(copyFrameBtn).not.toBeNull();

      await act(async () => {
        copyFrameBtn?.click();
        await Promise.resolve();
      });
      await flushPromises();

      expect(getContext).not.toHaveBeenCalled();
      expect(toBlob).not.toHaveBeenCalled();
      expect(mockFetchMedia).toHaveBeenCalledExactlyOnceWith("client-1", "mxc://example.org/video-thumb");
      expect(mockWriteClipboardImage).toHaveBeenCalledTimes(1);
      expect(new TextDecoder().decode(mockWriteClipboardImage.mock.calls[0]?.[0])).toBe(thumbPayload);
      await vi.waitFor(() => {
        expect(copyFrameBtn?.getAttribute("aria-label")).toBe("Copied to clipboard");
      });

      // Clipboard write rejection surfaces an error toast.
      mockWriteClipboardImage.mockRejectedValueOnce(new Error("Clipboard busy"));
      await act(async () => {
        copyFrameBtn?.click();
        await Promise.resolve();
      });
      await flushPromises();

      expect(toastErrorSpy).toHaveBeenCalledWith("Could not copy to clipboard. Please try again.");
      expect(getContext).not.toHaveBeenCalled();
      expect(toBlob).not.toHaveBeenCalled();
    } finally {
      if (originalGetContext) {
        Object.defineProperty(HTMLCanvasElement.prototype, "getContext", originalGetContext);
      } else {
        Reflect.deleteProperty(HTMLCanvasElement.prototype, "getContext");
      }
      if (originalToBlob) {
        Object.defineProperty(HTMLCanvasElement.prototype, "toBlob", originalToBlob);
      } else {
        Reflect.deleteProperty(HTMLCanvasElement.prototype, "toBlob");
      }
    }
  });

  it("hides Copy frame on non-blob videos without an mxc:// thumbnailUrl even after loadeddata", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "plain.mp4",
          clientId: "client-1",
          url: "mxc://example.org/no-thumb-video",
          mimeType: "video/mp4",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const video = await vi.waitFor(() => {
      const element = testRoot.container.querySelector<HTMLVideoElement>("video");
      expect(element).not.toBeNull();
      return element!;
    });
    Object.defineProperty(video, "readyState", { configurable: true, value: 2 });
    Object.defineProperty(video, "videoWidth", { configurable: true, value: 640 });
    Object.defineProperty(video, "videoHeight", { configurable: true, value: 360 });
    await act(async () => {
      video.dispatchEvent(new Event("loadeddata"));
      await Promise.resolve();
    });

    expect(testRoot.container.querySelector("[data-video-copy-frame='true']")).toBeNull();
  });

  it("keeps the video overlay visible while copying a frame and surfaces animatedFrameOnly notice", async () => {
    const toastInfoSpy = vi.spyOn(toast, "info").mockImplementation(() => "");
    let resolveCopy!: (value: { animatedFrameOnly: boolean }) => void;
    mockFetchMedia.mockResolvedValue({
      data: window.btoa("animated-thumb"),
      mimeType: "image/webp",
    });
    mockWriteClipboardImage.mockReturnValueOnce(new Promise<{ animatedFrameOnly: boolean }>((resolve) => {
      resolveCopy = resolve;
    }));

    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "clip.mp4",
          clientId: "client-1",
          url: "mxc://example.org/overlay-video",
          mimeType: "video/mp4",
          thumbnailUrl: "mxc://example.org/animated-thumb",
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const copyFrameBtn = await vi.waitFor(() => {
      const btn = testRoot.container.querySelector<HTMLButtonElement>("[data-video-copy-frame='true']");
      expect(btn).not.toBeNull();
      return btn!;
    });

    await act(async () => {
      copyFrameBtn.click();
      copyFrameBtn.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(copyFrameBtn.disabled).toBe(true);
    expect(copyFrameBtn.getAttribute("aria-label")).toBe("Copying frame...");
    expect(copyFrameBtn.closest("div")?.className).toContain("opacity-100");
    expect(mockFetchMedia).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCopy({ animatedFrameOnly: true });
      await Promise.resolve();
    });
    await flushPromises();

    expect(copyFrameBtn.disabled).toBe(false);
    expect(copyFrameBtn.getAttribute("aria-label")).toBe("Copied to clipboard");
    expect(toastInfoSpy).toHaveBeenCalledWith("Copied first frame as a static image.");
  });

  it("exposes Copy frame, Copy file, and download actions in the video context menu", async () => {
    const url = "mxc://example.org/context-menu-video";
    const resolvedKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url }));
    mockFetchMedia.mockResolvedValue({
      data: window.btoa("video-thumb-bytes"),
      mimeType: "image/jpeg",
    });

    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "clip.mp4",
          clientId: "client-1",
          url,
          mimeType: "video/mp4",
          thumbnailUrl: "mxc://example.org/video-thumb",
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const video = await vi.waitFor(() => {
      const element = testRoot.container.querySelector<HTMLVideoElement>("video");
      expect(element).not.toBeNull();
      return element!;
    });

    // Before download: Copy frame is available, Copy file is omitted.
    await act(async () => {
      video.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        cancelable: true,
        clientX: 24,
        clientY: 24,
      }));
      await Promise.resolve();
    });
    await flushPromises();
    expect(document.querySelector("[data-video-context-copy-frame-action='true']")?.textContent).toContain("Copy frame");
    expect(document.querySelector("[data-video-context-copy-file-action='true']")).toBeNull();

    await selectContextMenuItem("[data-video-context-copy-frame-action='true']");
    await flushPromises();
    expect(mockFetchMedia).toHaveBeenCalledWith("client-1", "mxc://example.org/video-thumb");
    expect(mockWriteClipboardImage).toHaveBeenCalledTimes(1);

    // After download: Copy file and Show in folder appear in the context menu.
    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "66666666-6666-4666-8666-666666666666",
        filename: "clip.mp4",
        localUrl: "tungstn-media-download://local/context-menu-video",
        mediaKey: resolvedKey,
        size: 4096,
        state: "completed",
      });
      await Promise.resolve();
    });
    await flushPromises();

    await act(async () => {
      video.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        cancelable: true,
        clientX: 24,
        clientY: 24,
      }));
      await Promise.resolve();
    });
    await flushPromises();
    expect(document.querySelector("[data-video-context-copy-file-action='true']")?.textContent).toContain("Copy file");
    expect(document.querySelector("[data-video-context-show-in-folder='true']")?.textContent).toContain("Show in folder");

    await selectContextMenuItem("[data-video-context-copy-file-action='true']");
    await flushPromises();
    expect(mockCopyMediaDownloadFile).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey: resolvedKey,
    });
  });

  it("renders download progress bar and error notice outside the aspect-ratio frame div", async () => {
    await act(async () => {
      testRoot.root.render(
        createElement(VideoMessage, {
          body: "layout-check.mp4",
          clientId: "client-1",
          url: "mxc://example.org/layout-check-video",
          mimeType: "video/mp4",
          thumbnailUrl: null,
          width: 640,
          height: 360,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const frame = await vi.waitFor(() => {
      const element = testRoot.container.querySelector<HTMLElement>("div[style]");
      expect(element?.style.aspectRatio).toBe("400 / 225");
      return element!;
    });
    const downloadBtn = await vi.waitFor(() => {
      const btn = testRoot.container.querySelector<HTMLButtonElement>("[data-video-download-action='true']");
      expect(btn).not.toBeNull();
      expect(btn?.disabled).toBe(false);
      return btn!;
    });

    await act(async () => {
      downloadBtn.click();
      await Promise.resolve();
    });
    await flushPromises();

    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 50_000,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey: req.mediaKey,
        phase: "downloading",
        totalBytes: 100_000,
      });
      await Promise.resolve();
    });

    const progress = testRoot.container.querySelector<HTMLElement>("[data-file-download-progress='true']");
    expect(progress).not.toBeNull();
    expect(frame.contains(progress)).toBe(false);
    expect(progress?.closest("div[style]")).toBeNull();
    expect(progress?.parentElement?.parentElement).toBe(frame.parentElement);

    await act(async () => {
      emitMediaDownloadFinished({
        code: "network",
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "layout-check.mp4",
        mediaKey: req.mediaKey,
        state: "failed",
      });
      await Promise.resolve();
    });

    const errorNotice = testRoot.container.querySelector<HTMLElement>("[data-media-download-error='true']");
    expect(errorNotice).not.toBeNull();
    expect(frame.contains(errorNotice)).toBe(false);
    expect(errorNotice?.closest("div[style]")).toBeNull();
    expect(errorNotice?.parentElement).toBe(frame.parentElement);
  });
});
