// @vitest-environment happy-dom
import { expectAccountMediaUrl } from "./media-message-test-harness";
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupMediaRendererElectronApi,
  cleanupMediaRendererTestRoot,
  createMediaRendererTestRoot,
  emitMediaDownloadFinished,
  emitMediaDownloadProgress,
  flushPromises,
  installMediaRendererElectronApi,
  installObjectUrlMock,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockOpenMediaDownload,
  mockShowMediaDownload,
  mockStartMediaDownload,
  mockStartMediaDownloadDrag,
  resetMediaRendererMocks,
  restoreObjectUrlMock,
  type MediaRendererTestRoot,
  type ObjectUrlMockState,
} from "./media-message-test-harness";
import { VideoMessage } from "./media/video-message";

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
});
