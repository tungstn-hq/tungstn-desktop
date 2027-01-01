// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupMediaRendererElectronApi,
  cleanupMediaRendererTestRoot,
  createMediaRendererTestRoot,
  emitMediaDownloadFinished,
  emitMediaDownloadProgress,
  flushPromises,
  installMediaRendererElectronApi,
  mediaDownloadFinishedListeners,
  mediaDownloadProgressListeners,
  mockCancelMediaDownload,
  mockCopyMediaDownloadFile,
  mockDiscardResumableMediaDownload,
  mockFetchMedia,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockListActiveMediaDownloads,
  mockListResumableMediaDownloads,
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
  legacyMediaDownloadIdentity,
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
    vi.restoreAllMocks();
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

  it("normalizes media identity across differing filenames/sizes and passes legacyMediaKey to getMediaDownloadStatus", async () => {
    const url = "mxc://example/shared-archive";
    const expectedCanonical = await createMediaDownloadKey(
      "client-1",
      mediaDownloadIdentity({ url }),
    );
    const expectedLegacyA = await createMediaDownloadKey(
      "client-1",
      legacyMediaDownloadIdentity({ filename: "first-name.bin", size: 1024, url }),
    );
    const expectedLegacyB = await createMediaDownloadKey(
      "client-1",
      legacyMediaDownloadIdentity({ filename: "second-name.bin", size: 2048, url }),
    );
    expect(expectedCanonical).not.toBe(expectedLegacyA);
    expect(expectedLegacyA).not.toBe(expectedLegacyB);

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "first-name.bin",
          url,
          size: 1024,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(mockGetMediaDownloadStatus).toHaveBeenCalledWith(expectedCanonical, expectedLegacyA);
    });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "second-name.bin",
          url,
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(mockGetMediaDownloadStatus).toHaveBeenLastCalledWith(expectedCanonical, expectedLegacyB);
    });
  });

  it("hydrates resumable partials on mount without an error banner and supports Resume and Discard", async () => {
    const url = "mxc://example/resumable-hydrated";
    const resolvedKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url }));
    mockListResumableMediaDownloads.mockResolvedValue([
      {
        bytesReceived: 2048,
        filename: "backup.tar.gz",
        mediaKey: resolvedKey,
        totalBytes: 4096,
        updatedAtMs: Date.now(),
      },
    ]);

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "backup.tar.gz",
          url,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Paused · 2.0 KB / 4.0 KB (50%)");
      expect(container.querySelector("button")?.textContent).toContain("Resume");
    });

    expect(container.querySelector("[data-media-download-error='true']")).toBeNull();
    const partialProgress = container.querySelector<HTMLElement>("[data-file-download-partial-progress='true']");
    expect(partialProgress?.getAttribute("aria-valuenow")).toBe("50");
    expect(container.querySelector("[data-file-download-progress='true']")).toBeNull();

    // Clicking primary Resume calls startMediaDownload with discardPartial: false, forceRedownload: false.
    const primary = container.querySelector<HTMLButtonElement>("button");
    mockStartMediaDownload.mockResolvedValueOnce({
      code: "too_many_concurrent_downloads",
      message: "Too many downloads.",
      state: "failed",
    });
    await act(async () => {
      primary?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      discardPartial: false,
      forceRedownload: false,
      mediaKey: resolvedKey,
    }));

    // Synchronous failure preserves resumable partial bytes and exposes error + Resume + Discard.
    expect(container.textContent).toContain("Paused · 2.0 KB / 4.0 KB (50%)");
    expect(container.textContent).toContain("Too many downloads are already running.");
    expect(container.querySelector("[data-media-download-resume='true']")).not.toBeNull();
    const discardBtn = container.querySelector<HTMLButtonElement>("[data-media-download-discard='true']");
    expect(discardBtn).not.toBeNull();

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
      expect(container.textContent).toContain("Ready to download");
      expect(container.querySelector("button")?.textContent).toContain("Download");
      expect(container.querySelector("[data-file-download-partial-progress='true']")).toBeNull();
      expect(container.querySelector("[data-media-download-error='true']")).toBeNull();
    });
  });

  it("preserves partial progress on live recoverable failure and resets EMA speed/ETA cleanly on 200 OK restart", async () => {
    let now = 1_000_000;
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);

    try {
      await act(async () => {
        root.render(
          createElement(FileMessage, {
            clientId: "client-1",
            body: "iso.img",
            url: "mxc://example/restartable-iso",
            size: 10_000,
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

      const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };

      // Live recoverable failure keeps bytesReceived/totalBytes and shows Resume + Discard.
      await act(async () => {
        emitMediaDownloadFinished({
          bytesReceived: 5_000,
          code: "network",
          downloadId: "11111111-1111-4111-8111-111111111111",
          filename: "iso.img",
          mediaKey: req.mediaKey,
          resumable: true,
          state: "failed",
          totalBytes: 10_000,
        });
        await Promise.resolve();
      });

      expect(container.textContent).toContain("Paused · 4.9 KB / 9.8 KB (50%)");
      expect(container.querySelector("[data-file-download-partial-progress='true']")?.getAttribute("aria-valuenow")).toBe("50");
      const noticeResume = container.querySelector<HTMLButtonElement>("[data-media-download-resume='true']");
      expect(noticeResume?.textContent).toBe("Resume");

      // Resume -> server ignores Range and sends 200 OK, dropping bytes from 5000 -> 1000 -> 3000.
      await act(async () => {
        noticeResume?.click();
        await Promise.resolve();
      });
      await flushPromises();

      await act(async () => {
        emitMediaDownloadProgress({
          bytesReceived: 5_000,
          downloadId: "11111111-1111-4111-8111-111111111111",
          mediaKey: req.mediaKey,
          phase: "downloading",
          totalBytes: 10_000,
        });
        await Promise.resolve();
      });

      // 200 OK byte reset drops bytesReceived below lastProgressBytes (5000 -> 1000).
      now += 500;
      await act(async () => {
        emitMediaDownloadProgress({
          bytesReceived: 1_000,
          downloadId: "11111111-1111-4111-8111-111111111111",
          mediaKey: req.mediaKey,
          phase: "downloading",
          totalBytes: 10_000,
        });
        await Promise.resolve();
      });
      expect(container.textContent).toContain("10%");
      expect(container.textContent).not.toContain("/s");

      // Subsequent progress after reset (1000 -> 3000 over 1s = 2000 B/s) immediately computes speed & ETA.
      now += 1_000;
      await act(async () => {
        emitMediaDownloadProgress({
          bytesReceived: 3_000,
          downloadId: "11111111-1111-4111-8111-111111111111",
          mediaKey: req.mediaKey,
          phase: "downloading",
          totalBytes: 10_000,
        });
        await Promise.resolve();
      });
      expect(container.textContent).toContain("30%");
      expect(container.textContent).toContain("2.0 KB/s");
      expect(container.textContent).toContain("4s");
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("exposes Copy file only for downloaded file cards and invalidates downloaded status on [missing]", async () => {
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "report.pdf",
          url: "mxc://example/copy-file-not-downloaded",
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    expect(container.querySelector("[data-media-copy-file='true']")).toBeNull();

    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "report.pdf",
      localUrl: "tungstn-media-download://local/report-copy",
      size: 2048,
    });
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "report.pdf",
          url: "mxc://example/copy-file-downloaded",
          size: 2048,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const copyButton = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>("[data-media-copy-file='true']");
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(copyButton.getAttribute("aria-label")).toBe("Copy file");

    const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });
    expect(mockCopyMediaDownloadFile).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey,
    });
    await vi.waitFor(() => {
      expect(copyButton.getAttribute("aria-label")).toBe("Copied to clipboard");
    });

    mockCopyMediaDownloadFile.mockRejectedValueOnce(new Error("Error: [missing] Media download not found"));
    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith("File is no longer available on disk.");
      expect(container.querySelector("[data-media-copy-file='true']")).toBeNull();
      expect(container.querySelector("button")?.textContent).toContain("Download");
    });
  });

  it("preserves resumable UI and progress when a synchronous start-failure finished event arrives before startMediaDownload resolves", async () => {
    const mediaKey = await createMediaDownloadKey(
      "client-1",
      mediaDownloadIdentity({ url: "mxc://example/sync-resume-race" }),
    );
    mockListResumableMediaDownloads.mockResolvedValueOnce([
      {
        bytesReceived: 5_000,
        filename: "archive.tar",
        mediaKey,
        totalBytes: 10_000,
        updatedAtMs: Date.now(),
      },
    ]);

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "archive.tar",
          url: "mxc://example/sync-resume-race",
          size: 10_000,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Paused · 4.9 KB / 9.8 KB (50%)");
    });

    // Simulate Electron emitting media-download-finished (even without resumable set) BEFORE invoke resolves.
    mockStartMediaDownload.mockImplementationOnce(async () => {
      emitMediaDownloadFinished({
        code: "too_many_concurrent_downloads",
        downloadId: "22222222-2222-4222-8222-222222222222",
        filename: "archive.tar",
        mediaKey,
        state: "failed",
      });
      return {
        code: "too_many_concurrent_downloads",
        downloadId: "22222222-2222-4222-8222-222222222222",
        state: "failed",
      };
    });

    const primaryButton = container.querySelector<HTMLButtonElement>("button");
    await act(async () => {
      primaryButton?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(container.textContent).toContain("Paused · 4.9 KB / 9.8 KB (50%)");
    expect(container.querySelector("[data-media-download-resume='true']")?.textContent).toBe("Resume");
    expect(container.querySelector("[data-media-download-discard='true']")).not.toBeNull();
  });

  it("reconciles stale active downloads on remount after finishing while detached (completed, idle, and resumable)", async () => {
    const completedUrl = "mxc://example/detached-completed";
    const completedKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url: completedUrl }));

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "report.pdf",
          url: completedUrl,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    const startButton = container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(startButton?.disabled).toBe(false));
    await act(async () => {
      startButton?.click();
      await Promise.resolve();
    });
    await flushPromises();

    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 2048,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey: completedKey,
        phase: "downloading",
        totalBytes: 4096,
      });
      await Promise.resolve();
    });
    expect(container.querySelector("[data-file-download-progress='true']")?.getAttribute("aria-valuenow")).toBe("50");

    // Unmount the last consumer so global IPC listeners detach and hydratedClients clears.
    await act(async () => {
      root.unmount();
    });
    expect(mediaDownloadProgressListeners.size).toBe(0);
    expect(mediaDownloadFinishedListeners.size).toBe(0);

    // Download finishes while detached: active list is now empty and status on disk is downloaded.
    mockListActiveMediaDownloads.mockResolvedValue([]);
    mockListResumableMediaDownloads.mockResolvedValue([]);
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "report.pdf",
      localUrl: "tungstn-media-download://local/report-detached",
      size: 4096,
    });

    root = createRoot(container);
    testRoot.root = root;
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "report.pdf",
          url: completedUrl,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(container.querySelector("[data-file-download-progress='true']")).toBeNull();
      expect(container.textContent).toContain("Downloaded");
      const btn = container.querySelector<HTMLButtonElement>("button");
      expect(btn?.disabled).toBe(false);
      expect(btn?.textContent).toContain("Open");
    });

    // Also verify unmount -> finish as resumable partial -> remount cleanly shows Paused / Resume.
    const resumableUrl = "mxc://example/detached-resumable";
    const resumableKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url: resumableUrl }));
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: false,
      downloadedAt: null,
      filename: null,
      localUrl: null,
      size: null,
    });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "backup.bin",
          url: resumableUrl,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const secondButton = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>("button");
      expect(btn?.disabled).toBe(false);
      return btn!;
    });
    await act(async () => {
      secondButton.click();
      await Promise.resolve();
    });
    await flushPromises();

    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 1024,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey: resumableKey,
        phase: "downloading",
        totalBytes: 4096,
      });
      await Promise.resolve();
    });
    expect(container.querySelector("[data-file-download-progress='true']")?.getAttribute("aria-valuenow")).toBe("25");

    await act(async () => {
      root.unmount();
    });
    expect(mediaDownloadProgressListeners.size).toBe(0);
    expect(mediaDownloadFinishedListeners.size).toBe(0);

    mockListActiveMediaDownloads.mockResolvedValue([]);
    mockListResumableMediaDownloads.mockResolvedValue([
      {
        bytesReceived: 2048,
        filename: "backup.bin",
        mediaKey: resumableKey,
        totalBytes: 4096,
        updatedAtMs: Date.now(),
      },
    ]);

    root = createRoot(container);
    testRoot.root = root;
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "backup.bin",
          url: resumableUrl,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(container.querySelector("[data-file-download-progress='true']")).toBeNull();
      expect(container.textContent).toContain("Paused · 2.0 KB / 4.0 KB (50%)");
      const btn = container.querySelector<HTMLButtonElement>("button");
      expect(btn?.disabled).toBe(false);
      expect(btn?.textContent).toContain("Resume");
    });

    // Also verify unmount -> cancelled/non-resumable failure -> remount reconciles to idle Download.
    const idleUrl = "mxc://example/detached-idle";
    const idleKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url: idleUrl }));
    mockListActiveMediaDownloads.mockResolvedValue([]);
    mockListResumableMediaDownloads.mockResolvedValue([]);
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: false,
      downloadedAt: null,
      filename: null,
      localUrl: null,
      size: null,
    });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "cancelled.pdf",
          url: idleUrl,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const thirdButton = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>("button");
      expect(btn?.disabled).toBe(false);
      return btn!;
    });
    await act(async () => {
      thirdButton.click();
      await Promise.resolve();
    });
    await flushPromises();
    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 512,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey: idleKey,
        phase: "downloading",
        totalBytes: 4096,
      });
      await Promise.resolve();
    });
    await act(async () => {
      root.unmount();
    });
    expect(mediaDownloadProgressListeners.size).toBe(0);

    root = createRoot(container);
    testRoot.root = root;
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "cancelled.pdf",
          url: idleUrl,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(container.querySelector("[data-file-download-progress='true']")).toBeNull();
      expect(container.textContent).toContain("Ready to download");
      const btn = container.querySelector<HTMLButtonElement>("button");
      expect(btn?.disabled).toBe(false);
      expect(btn?.textContent).toContain("Download");
    });
  });

  it("ignores late progress frames for cancelled ({ ok: false }) or superseded downloadIds", async () => {
    const url = "mxc://example/late-progress-guard";
    const mediaKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url }));

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "archive.pdf",
          url,
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    const button = container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(button?.disabled).toBe(false));

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await flushPromises();

    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 1024,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey,
        phase: "downloading",
        totalBytes: 4096,
      });
      await Promise.resolve();
    });

    // Cancel returns { ok: false }, transitioning locally to cancelled while retaining targetDownloadId.
    mockCancelMediaDownload.mockResolvedValueOnce({ ok: false });
    const cancelButton = container.querySelector<HTMLButtonElement>("[data-media-download-cancel='true']");
    await act(async () => {
      cancelButton?.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(container.textContent).toContain("Download cancelled");
    expect(container.querySelector("[data-file-download-progress='true']")).toBeNull();

    // Late progress frame for the cancelled downloadId must NOT resurrect downloading state.
    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 2048,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey,
        phase: "downloading",
        totalBytes: 4096,
      });
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Download cancelled");
    expect(container.querySelector("[data-file-download-progress='true']")).toBeNull();
    expect(button?.disabled).toBe(false);

    // Start a fresh download with a new downloadId and verify stale frames from the previous downloadId are ignored.
    mockStartMediaDownload.mockResolvedValueOnce({
      downloadId: "22222222-2222-4222-8222-222222222222",
      progress: { bytesReceived: 0, phase: "queued", totalBytes: 4096 },
      state: "queued",
    });
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await flushPromises();

    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 1024,
        downloadId: "22222222-2222-4222-8222-222222222222",
        mediaKey,
        phase: "downloading",
        totalBytes: 4096,
      });
      await Promise.resolve();
    });
    expect(container.querySelector("[data-file-download-progress='true']")?.getAttribute("aria-valuenow")).toBe("25");

    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 3072,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey,
        phase: "downloading",
        totalBytes: 4096,
      });
      await Promise.resolve();
    });
    expect(container.querySelector("[data-file-download-progress='true']")?.getAttribute("aria-valuenow")).toBe("25");
  });

  it("re-queries listResumableMediaDownloads on sidecar_restarted failure without resumable and surfaces Resume when persisted", async () => {
    const url = "mxc://example/sidecar-restart-partial";
    const mediaKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url }));

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "big-archive.tar.gz",
          url,
          size: 8192,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    const button = container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(button?.disabled).toBe(false));

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });
    await flushPromises();

    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 2048,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey,
        phase: "downloading",
        totalBytes: 8192,
      });
      await Promise.resolve();
    });

    mockListResumableMediaDownloads.mockClear();
    mockListResumableMediaDownloads.mockResolvedValueOnce([
      {
        bytesReceived: 4096,
        filename: "big-archive.tar.gz",
        mediaKey,
        totalBytes: 8192,
        updatedAtMs: Date.now(),
      },
    ]);

    await act(async () => {
      emitMediaDownloadFinished({
        code: "sidecar_restarted",
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "big-archive.tar.gz",
        mediaKey,
        state: "failed",
      });
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockListResumableMediaDownloads).toHaveBeenCalledExactlyOnceWith({ clientId: "client-1" });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Download was interrupted because the background service restarted.");
      expect(container.textContent).toContain("Paused · 4.0 KB / 8.0 KB (50%)");
      expect(container.querySelector("[data-media-download-resume='true']")?.textContent).toBe("Resume");
      expect(container.querySelector("[data-media-download-retry='true']")).toBeNull();
    });

    // When no resumable partial exists on disk after sidecar restart, it remains non-resumable Retry.
    const crashUrl = "mxc://example/sidecar-restart-no-partial";
    const crashKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url: crashUrl }));
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "crash.tar.gz",
          url: crashUrl,
          size: 8192,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    const crashBtn = await vi.waitFor(() => {
      const btn = container.querySelector<HTMLButtonElement>("button");
      expect(btn?.disabled).toBe(false);
      return btn!;
    });
    await act(async () => {
      crashBtn.click();
      await Promise.resolve();
    });
    await flushPromises();

    mockListResumableMediaDownloads.mockClear();
    mockListResumableMediaDownloads.mockResolvedValueOnce([]);
    await act(async () => {
      emitMediaDownloadFinished({
        code: "sidecar_restarted",
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "crash.tar.gz",
        mediaKey: crashKey,
        state: "failed",
      });
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockListResumableMediaDownloads).toHaveBeenCalledExactlyOnceWith({ clientId: "client-1" });
    expect(container.querySelector("[data-media-download-retry='true']")?.textContent).toBe("Retry");
    expect(container.querySelector("[data-media-download-resume='true']")).toBeNull();
  });
});
