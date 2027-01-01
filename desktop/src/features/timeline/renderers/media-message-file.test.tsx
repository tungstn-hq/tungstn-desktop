// @vitest-environment happy-dom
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
  mockCancelMediaDownload,
  mockFetchMedia,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockListActiveMediaDownloads,
  mockOpenMediaDownload,
  mockShowMediaDownload,
  mockStartMediaDownload,
  mockStartMediaDownloadDrag,
  resetMediaRendererMocks,
  type MediaRendererTestRoot,
} from "./media-message-test-harness";
import { FileMessage } from "./media/file-message";
import { getMediaDownloadDragProps } from "./media/media-download-drag";
import {
  createMediaDownloadKey,
  mediaDownloadIdentity,
} from "./media/media-download-service";
import type { MediaDownloadController } from "./media/use-media-download";

describe("FileMessage", () => {
  let testRoot: MediaRendererTestRoot;
  let container: HTMLDivElement;
  let root: MediaRendererTestRoot["root"];

  beforeEach(() => {
    testRoot = createMediaRendererTestRoot();
    container = testRoot.container;
    root = testRoot.root;
    resetMediaRendererMocks();
    installMediaRendererElectronApi();
  });

  afterEach(async () => {
    await cleanupMediaRendererTestRoot(testRoot);
    cleanupMediaRendererElectronApi();
  });

  it("renders plain file messages as streaming download buttons", async () => {
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "archive.tar.gz",
          url: "mxc://example/archive",
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    expect(container.querySelector("a")).toBeNull();
    const button = container.querySelector<HTMLButtonElement>("button");
    expect(button?.textContent).toContain("archive.tar.gz");
    expect(button?.textContent).toContain("4.0 KB");
    expect(button?.textContent).toContain("Download");

    await vi.waitFor(() => expect(button?.disabled).toBe(false));

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      filename: "archive.tar.gz",
      mediaKey: expect.stringMatching(/^client-1~sha256:[a-f0-9]{64}$/),
      url: "mxc://example/archive",
    }));
  });

  it("shows send-queue local files as uploading instead of downloadable", async () => {
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "archive.tar.gz",
          url: "mxc://send-queue.localhost/upload-id",
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    const button = container.querySelector<HTMLButtonElement>("button");
    expect(button?.disabled).toBe(true);
    expect(button?.textContent).toContain("archive.tar.gz");
    expect(button?.textContent).toContain("Uploading...");
    expect(button?.textContent).not.toContain("Download");

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });

    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    expect(mockStartMediaDownload).not.toHaveBeenCalled();
  });

  it("sanitizes crafted filenames before starting streaming downloads", async () => {
    const craftedFilename = "\u202E../bad\u0001/name\\      .txt";

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: craftedFilename,
          url: "mxc://example/crafted-file",
          size: 4096,
          previewMedia: false,
        }),
      );
    });

    const button = container.querySelector<HTMLButtonElement>("button");
    expect(button?.querySelector("bdi.shrink-0")?.textContent).toBe(".txt");
    expect(button?.textContent).not.toContain("\u202e");
    await vi.waitFor(() => expect(button?.disabled).toBe(false));

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      filename: "_bad_name_ .txt",
    }));
  });

  it("downloads encrypted file messages via streaming startMediaDownload without fetchMediaSource", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-file" } });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "secret.tar.gz",
          url: "",
          sourceJson,
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    const button = container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(button?.disabled).toBe(false));

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      filename: "secret.tar.gz",
      mediaKey: expect.stringMatching(/^client-1~sha256:[a-f0-9]{64}$/),
      sourceJson,
    }));
  });

  it("renders real determinate progress, supports cancel, and updates on completion", async () => {
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "archive.tar.gz",
          url: "mxc://example/archive",
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    const button = container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(button?.disabled).toBe(false));
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await flushPromises();

    const startCall = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
    expect(button?.disabled).toBe(true);

    // Indeterminate while queued.
    const initialProgress = container.querySelector<HTMLElement>("[data-file-download-progress='true']");
    expect(initialProgress).not.toBeNull();
    expect(initialProgress?.getAttribute("data-file-download-progress-indeterminate")).toBe("true");
    expect(initialProgress?.getAttribute("aria-label")).toBe("Download progress");

    // Determinate once downloading bytes arrive.
    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 2048,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey: startCall.mediaKey,
        phase: "downloading",
        totalBytes: 4096,
      });
      await Promise.resolve();
    });

    const progress = container.querySelector<HTMLElement>("[data-file-download-progress='true']");
    expect(progress?.getAttribute("aria-valuenow")).toBe("50");
    expect(progress?.querySelector("span")?.getAttribute("style")).toContain("scaleX(0.5)");

    const cancelButton = container.querySelector<HTMLButtonElement>("[data-media-download-cancel='true']");
    expect(cancelButton).not.toBeNull();
    await act(async () => {
      cancelButton?.click();
      await Promise.resolve();
    });
    expect(mockCancelMediaDownload).toHaveBeenCalledWith({
      clientId: "client-1",
      downloadId: "11111111-1111-4111-8111-111111111111",
    });

    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "archive.tar.gz",
        mediaKey: startCall.mediaKey,
        state: "cancelled",
      });
      await Promise.resolve();
    });

    expect(button?.disabled).toBe(false);
    expect(container.textContent).toContain("Download cancelled");
  });

  it("shows localized error messages and retry on failure and supports Save As", async () => {
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "big-video.mp4",
          url: "mxc://example/big-video",
          size: 100_000_000,
          previewMedia: true,
        }),
      );
    });

    const saveAsButton = container.querySelector<HTMLButtonElement>("[data-media-save-as='true']");
    await vi.waitFor(() => expect(saveAsButton?.disabled).toBe(false));
    await act(async () => {
      saveAsButton?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      saveAs: true,
    }));
    const startCall = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };

    await act(async () => {
      emitMediaDownloadFinished({
        code: "disk_full",
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "big-video.mp4",
        mediaKey: startCall.mediaKey,
        message: "Not enough free disk space.",
        state: "failed",
      });
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Not enough free disk space to save this file.");
    const retryButton = container.querySelector<HTMLButtonElement>("[data-media-download-retry='true']");
    expect(retryButton).not.toBeNull();
    await act(async () => {
      retryButton?.click();
      await Promise.resolve();
    });
    expect(mockStartMediaDownload).toHaveBeenCalledTimes(2);
  });

  it("hydrates active downloads on mount via listActiveMediaDownloads", async () => {
    const resolvedKey = await createMediaDownloadKey(
      "client-1",
      mediaDownloadIdentity({
        filename: "reloaded.bin",
        size: 1000,
        url: "mxc://example/reloaded",
      }),
    );
    mockListActiveMediaDownloads.mockResolvedValue([
      {
        bytesReceived: 750,
        cancelling: false,
        downloadId: "22222222-2222-4222-8222-222222222222",
        filename: "reloaded.bin",
        mediaKey: resolvedKey,
        phase: "downloading",
        totalBytes: 1000,
      },
    ]);

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "reloaded.bin",
          url: "mxc://example/reloaded",
          size: 1000,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      const progress = container.querySelector<HTMLElement>("[data-file-download-progress='true']");
      expect(progress?.getAttribute("aria-valuenow")).toBe("75");
    });
  });

  it("shows Open, Save as, and Show in folder actions for downloaded allowlisted files and retains status on transient open failure", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "notes.pdf",
      localUrl: "tungstn-media-download://local/notes",
      size: 4096,
    });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "notes.pdf",
          url: "mxc://example/notes",
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Downloaded");
      expect(container.querySelector("button")?.textContent).toContain("Open");
    });

    const primary = container.querySelector<HTMLButtonElement>("button");
    const showInFolder = container.querySelector<HTMLButtonElement>("button[aria-label='Show in folder']");
    const saveAs = container.querySelector<HTMLButtonElement>("[data-media-save-as='true']");
    expect(showInFolder).not.toBeNull();
    expect(saveAs).not.toBeNull();

    // Transient OS open error must NOT clear stored downloaded status.
    mockOpenMediaDownload.mockResolvedValueOnce({ ok: false, reason: "No application associated" });
    await act(async () => {
      primary?.click();
      await Promise.resolve();
    });
    await flushPromises();
    expect(container.textContent).toContain("Downloaded");
    expect(container.textContent).toContain("Download failed.");

    await act(async () => {
      showInFolder?.click();
      await Promise.resolve();
    });

    const mediaKey = mockGetMediaDownloadStatus.mock.calls[0]?.[0];
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(mediaKey);
    expect(mockShowMediaDownload).toHaveBeenCalledWith(mediaKey);
  });

  it.each([
    { filename: "archive.tar.gz", mediaId: "archive", previewMedia: true },
    { filename: "notes.md", mediaId: "notes-md", previewMedia: false },
  ])("shows Show in folder as primary action (no duplicate folder button) for downloaded reveal-only $filename", async ({ filename, mediaId, previewMedia }) => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename,
      localUrl: "tungstn-media-download://local/reveal-only",
      size: 4096,
    });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: filename,
          url: `mxc://example/${mediaId}`,
          size: 4096,
          previewMedia,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Downloaded");
      expect(container.querySelector("button")?.textContent).toContain("Show in folder");
    });

    expect(container.querySelector("button[aria-label='Show in folder']")).toBeNull();
    const primary = container.querySelector<HTMLButtonElement>("button");
    await act(async () => {
      primary?.click();
      await Promise.resolve();
    });

    const mediaKey = mockGetMediaDownloadStatus.mock.calls[0]?.[0];
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(mediaKey);
    expect(mockShowMediaDownload).not.toHaveBeenCalled();
  });

  it("enables native file drag-out only for downloaded file cards", async () => {
    // Non-downloaded file card is not draggable.
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "report.pdf",
          url: "mxc://example/not-downloaded-file",
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    expect(container.querySelector("[data-media-download-draggable='true']")).toBeNull();
    expect(container.querySelector("[draggable='true']")).toBeNull();
    const nonDownloadedDrag = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => {
      container.querySelector("button")?.dispatchEvent(nonDownloadedDrag);
    });
    expect(nonDownloadedDrag.defaultPrevented).toBe(false);
    expect(mockStartMediaDownloadDrag).not.toHaveBeenCalled();

    // Downloaded file card is draggable and calls startMediaDownloadDrag.
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "report.pdf",
      localUrl: "tungstn-media-download://local/report",
      size: 2048,
    });
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "report.pdf",
          url: "mxc://example/downloaded-file",
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const draggableCard = await vi.waitFor(() => {
      const element = container.querySelector<HTMLElement>("[data-media-download-draggable='true']");
      expect(element).not.toBeNull();
      return element!;
    });
    expect(draggableCard.getAttribute("draggable")).toBe("true");

    const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
    const dragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => {
      draggableCard.dispatchEvent(dragEvent);
    });
    expect(dragEvent.defaultPrevented).toBe(true);
    expect(mockStartMediaDownloadDrag).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey,
    });
  });

  it("refuses drag props when mediaKey client scope mismatches or Electron drag API is unavailable", () => {
    const baseDownload = {
      downloadStatus: {
        downloaded: true,
        downloadedAt: Date.now(),
        filename: "report.pdf",
        localUrl: "tungstn-media-download://local/report",
        size: 123,
      },
      mediaKey: `client-2~sha256:${"a".repeat(64)}`,
      unavailable: false,
    } as MediaDownloadController;

    expect(getMediaDownloadDragProps({
      clientId: "client-1",
      download: baseDownload,
    })).toEqual({});

    cleanupMediaRendererElectronApi();
    expect(getMediaDownloadDragProps({
      clientId: "client-2",
      download: baseDownload,
    })).toEqual({});
  });
});
