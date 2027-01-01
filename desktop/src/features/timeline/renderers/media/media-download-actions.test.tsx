// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaDownloadActions, MediaDownloadErrorNotice } from "./media-download-actions";
import type { MediaDownloadController } from "./use-media-download";

function makeDownloadController(
  overrides: Partial<MediaDownloadController> & { filename?: string } = {},
): MediaDownloadController {
  const { filename = "photo.png", ...rest } = overrides;
  return {
    bytesPerSecond: null,
    bytesReceived: 0,
    downloadFailed: false,
    downloadId: null,
    downloadProgress: 0,
    downloadState: "idle",
    downloadStatus: {
      downloaded: true,
      downloadedAt: 1,
      filename,
      localUrl: "tungstn-media-download://local/key",
      size: 1024,
    },
    errorCode: null,
    errorMessage: null,
    etaSeconds: null,
    handleCancel: vi.fn(),
    handleDownload: vi.fn(),
    handleOpenDownloaded: vi.fn(),
    handlePrimaryAction: vi.fn(),
    handleRetry: vi.fn(),
    handleSaveAs: vi.fn(),
    handleShowDownloaded: vi.fn(),
    isBusy: false,
    isCancelling: false,
    isDownloading: false,
    isIndeterminate: false,
    isOpening: false,
    mediaKey: "client-1~sha256:" + "a".repeat(64),
    progressPercent: 0,
    retryAfterMs: null,
    retryCountdownSeconds: null,
    showProgress: false,
    statusReady: true,
    totalBytes: null,
    unavailable: false,
    ...rest,
  };
}

describe("MediaDownloadActions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders only Show in folder (never Open) for reveal-only executable formats", async () => {
    for (const filename of ["payload.terminal", "installer.msix", "script.py", "archive.deb"]) {
      await act(async () => {
        root.render(createElement(MediaDownloadActions, {
          download: makeDownloadController({ filename }),
        }));
      });

      const primary = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
      expect(primary?.getAttribute("aria-label"), filename).toBe("Show in folder");
      expect(container.querySelector("[data-media-show-in-folder='true']"), filename).toBeNull();
    }
  });

  it("renders Open, Save as, and Show in folder for allowlisted passive files", async () => {
    for (const filename of ["photo.png", "report.pdf", "clip.mp4"]) {
      const controller = makeDownloadController({ filename });
      await act(async () => {
        root.render(createElement(MediaDownloadActions, {
          download: controller,
        }));
      });

      const primary = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
      expect(primary?.getAttribute("aria-label"), filename).toBe("Open");
      expect(container.querySelector("[data-media-show-in-folder='true']"), filename).not.toBeNull();
      const saveAs = container.querySelector<HTMLButtonElement>("[data-media-save-as='true']");
      expect(saveAs, filename).not.toBeNull();
      await act(async () => {
        saveAs?.click();
      });
      expect(controller.handleSaveAs).toHaveBeenCalledTimes(1);
    }
  });

  it("renders an active cancel button during streaming downloads", async () => {
    const controller = makeDownloadController({
      bytesReceived: 512,
      downloadId: "dl-1",
      downloadProgress: 0.5,
      downloadState: "downloading",
      downloadStatus: {
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      },
      isBusy: true,
      isDownloading: true,
      progressPercent: 50,
      showProgress: true,
      totalBytes: 1024,
    });

    await act(async () => {
      root.render(createElement(MediaDownloadActions, { download: controller }));
    });

    const cancel = container.querySelector<HTMLButtonElement>("[data-media-download-cancel='true']");
    expect(cancel).not.toBeNull();
    expect(cancel?.disabled).toBe(false);
    await act(async () => {
      cancel?.click();
    });
    expect(controller.handleCancel).toHaveBeenCalledTimes(1);
  });

  it("renders actionable localized error text and rate-limited retry countdown", async () => {
    const controller = makeDownloadController({
      downloadFailed: true,
      downloadState: "failed",
      downloadStatus: {
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      },
      errorCode: "rate_limited",
      retryAfterMs: 5000,
      retryCountdownSeconds: 5,
    });

    await act(async () => {
      root.render(createElement(MediaDownloadErrorNotice, { download: controller }));
    });

    expect(container.textContent).toContain("Too many requests. Try again in 5s.");
    const retry = container.querySelector<HTMLButtonElement>("[data-media-download-retry='true']");
    expect(retry?.disabled).toBe(true);
    expect(retry?.textContent).toContain("Retry (5s)");

    const readyRetryController = makeDownloadController({
      downloadFailed: true,
      downloadState: "failed",
      downloadStatus: {
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      },
      errorCode: "disk_full",
      retryCountdownSeconds: null,
    });
    await act(async () => {
      root.render(createElement(MediaDownloadErrorNotice, { download: readyRetryController }));
    });
    expect(container.textContent).toContain("Not enough free disk space");
    const retryBtn = container.querySelector<HTMLButtonElement>("[data-media-download-retry='true']");
    expect(retryBtn?.disabled).toBe(false);
    await act(async () => {
      retryBtn?.click();
    });
    expect(readyRetryController.handleRetry).toHaveBeenCalledTimes(1);
  });

  it("supports icon-sm sizing, showSaveAs toggle, unavailable state, and failed retry countdown on primary action", async () => {
    const smController = makeDownloadController({
      downloadStatus: {
        downloaded: true,
        downloadedAt: 1,
        filename: null,
        localUrl: "tungstn-media-download://local/key",
        size: 128,
      },
    });
    await act(async () => {
      root.render(createElement(MediaDownloadActions, {
        download: smController,
        filename: "script.py",
        showSaveAs: false,
        size: "icon-sm",
      }));
    });

    const primary = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
    expect(primary?.className).toContain("h-7");
    expect(primary?.getAttribute("aria-label")).toBe("Show in folder");
    expect(primary?.querySelector("svg")?.getAttribute("class")).toContain("h-3.5");
    expect(container.querySelector("[data-media-save-as='true']")).toBeNull();
    expect(container.querySelector("[data-media-show-in-folder='true']")).toBeNull();

    const unavailableController = makeDownloadController({
      downloadStatus: {
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      },
      unavailable: true,
    });
    await act(async () => {
      root.render(createElement(MediaDownloadActions, { download: unavailableController }));
    });
    expect(container.querySelector<HTMLButtonElement>("[data-media-download-action='true']")?.disabled).toBe(true);
    expect(container.querySelector("[data-media-save-as='true']")).toBeNull();

    const waitingRetryController = makeDownloadController({
      downloadFailed: true,
      downloadState: "failed",
      downloadStatus: {
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      },
      errorCode: "rate_limited",
      retryAfterMs: 5000,
      retryCountdownSeconds: 5,
    });
    await act(async () => {
      root.render(createElement(MediaDownloadActions, { download: waitingRetryController }));
    });
    const waitingPrimary = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
    expect(waitingPrimary?.getAttribute("aria-label")).toBe("Retry (5s)");
    expect(waitingPrimary?.disabled).toBe(true);

    const readyRetryController = makeDownloadController({
      downloadFailed: true,
      downloadState: "failed",
      downloadStatus: {
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      },
      errorCode: "network",
      retryCountdownSeconds: null,
    });
    await act(async () => {
      root.render(createElement(MediaDownloadActions, { download: readyRetryController }));
    });
    const readyPrimary = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
    expect(readyPrimary?.getAttribute("aria-label")).toBe("Retry");
    expect(readyPrimary?.disabled).toBe(false);
    await act(async () => {
      readyPrimary?.click();
    });
    expect(readyRetryController.handleRetry).toHaveBeenCalledTimes(1);
  });
});
