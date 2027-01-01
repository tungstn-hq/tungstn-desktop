// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";
import { MediaDownloadActions, MediaDownloadErrorNotice } from "./media-download-actions";
import { describeMediaDownloadStatus } from "./media-download-ui";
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
    handleDiscardPartial: vi.fn(),
    handleDownload: vi.fn(),
    handleInvalidateDownloaded: vi.fn(),
    handleOpenDownloaded: vi.fn(),
    handlePrimaryAction: vi.fn(),
    handleResume: vi.fn(),
    handleRetry: vi.fn(),
    handleSaveAs: vi.fn(),
    handleShowDownloaded: vi.fn(),
    isBusy: false,
    isCancelling: false,
    isDiscardingPartial: false,
    isDownloading: false,
    isIndeterminate: false,
    isOpening: false,
    isResumable: false,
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
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "electronAPI");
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

  it("renders Resume and Discard partial actions and paused status formatting for resumable partials", async () => {
    const t = ((_key: string, options?: { defaultValue?: string; percent?: number; received?: string; seconds?: number; total?: string }) => {
      let result = options?.defaultValue ?? _key;
      if (options?.received !== undefined) result = result.replace("{{received}}", options.received);
      if (options?.total !== undefined) result = result.replace("{{total}}", options.total);
      if (options?.percent !== undefined) result = result.replace("{{percent}}", String(options.percent));
      if (options?.seconds !== undefined) result = result.replace("{{seconds}}", String(options.seconds));
      return result;
    }) as unknown as TFunction;

    const notDownloadedStatus = {
      downloaded: false,
      downloadedAt: null,
      filename: null,
      localUrl: null,
      size: null,
    };

    expect(
      describeMediaDownloadStatus(
        makeDownloadController({
          bytesReceived: 512,
          downloadProgress: 0.5,
          downloadStatus: notDownloadedStatus,
          isResumable: true,
          progressPercent: 50,
          totalBytes: 1024,
        }),
        t,
      ),
    ).toBe("Paused · 512 B / 1.0 KB (50%)");

    expect(
      describeMediaDownloadStatus(
        makeDownloadController({
          bytesReceived: 512,
          downloadStatus: notDownloadedStatus,
          isResumable: true,
          totalBytes: null,
        }),
        t,
      ),
    ).toBe("Paused · 512 B");

    expect(
      describeMediaDownloadStatus(
        makeDownloadController({
          bytesReceived: 0,
          downloadStatus: notDownloadedStatus,
          isResumable: true,
          totalBytes: null,
        }),
        t,
      ),
    ).toBe("Paused");

    // MediaDownloadActions in resumable idle state: Resume + Discard partial.
    const resumableController = makeDownloadController({
      bytesReceived: 512,
      downloadProgress: 0.5,
      downloadState: "idle",
      downloadStatus: notDownloadedStatus,
      isResumable: true,
      progressPercent: 50,
      totalBytes: 1024,
    });
    await act(async () => {
      root.render(createElement(MediaDownloadActions, { download: resumableController }));
    });
    const resumeBtn = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
    const discardBtn = container.querySelector<HTMLButtonElement>("[data-media-download-discard='true']");
    expect(resumeBtn?.getAttribute("aria-label")).toBe("Resume");
    expect(resumeBtn?.disabled).toBe(false);
    expect(discardBtn?.getAttribute("aria-label")).toBe("Discard partial download");
    expect(discardBtn?.disabled).toBe(false);
    await act(async () => {
      resumeBtn?.click();
      discardBtn?.click();
    });
    expect(resumableController.handleResume).toHaveBeenCalledTimes(1);
    expect(resumableController.handleDiscardPartial).toHaveBeenCalledTimes(1);

    // Rate-limited resumable failure in MediaDownloadActions + MediaDownloadErrorNotice.
    const rateLimitedResumable = makeDownloadController({
      bytesReceived: 512,
      downloadFailed: true,
      downloadState: "failed",
      downloadStatus: notDownloadedStatus,
      errorCode: "rate_limited",
      isResumable: true,
      retryAfterMs: 5000,
      retryCountdownSeconds: 5,
      totalBytes: 1024,
    });
    await act(async () => {
      root.render(createElement(MediaDownloadActions, { download: rateLimitedResumable }));
    });
    const rateLimitedPrimary = container.querySelector<HTMLButtonElement>("[data-media-download-action='true']");
    expect(rateLimitedPrimary?.getAttribute("aria-label")).toBe("Resume (5s)");
    expect(rateLimitedPrimary?.disabled).toBe(true);

    await act(async () => {
      root.render(createElement(MediaDownloadErrorNotice, { download: rateLimitedResumable }));
    });
    const noticeResume = container.querySelector<HTMLButtonElement>("[data-media-download-resume='true']");
    const noticeDiscard = container.querySelector<HTMLButtonElement>("[data-media-download-discard='true']");
    expect(container.querySelector("[data-media-download-retry='true']")).toBeNull();
    expect(noticeResume?.textContent).toBe("Resume (5s)");
    expect(noticeResume?.disabled).toBe(true);
    expect(noticeDiscard?.textContent).toBe("Discard partial");
    expect(noticeDiscard?.disabled).toBe(false);

    // Ready resumable failure notice enables Resume + Discard, and isDiscardingPartial disables both.
    const readyResumableNotice = makeDownloadController({
      bytesReceived: 512,
      downloadFailed: true,
      downloadState: "failed",
      downloadStatus: notDownloadedStatus,
      errorCode: "network",
      isResumable: true,
      totalBytes: 1024,
    });
    await act(async () => {
      root.render(createElement(MediaDownloadErrorNotice, { download: readyResumableNotice }));
    });
    const readyNoticeResume = container.querySelector<HTMLButtonElement>("[data-media-download-resume='true']");
    const readyNoticeDiscard = container.querySelector<HTMLButtonElement>("[data-media-download-discard='true']");
    expect(readyNoticeResume?.textContent).toBe("Resume");
    expect(readyNoticeResume?.disabled).toBe(false);
    await act(async () => {
      readyNoticeResume?.click();
      readyNoticeDiscard?.click();
    });
    expect(readyResumableNotice.handleResume).toHaveBeenCalledTimes(1);
    expect(readyResumableNotice.handleDiscardPartial).toHaveBeenCalledTimes(1);

    const discardingNotice = makeDownloadController({
      bytesReceived: 512,
      downloadFailed: true,
      downloadState: "failed",
      downloadStatus: notDownloadedStatus,
      errorCode: "network",
      isDiscardingPartial: true,
      isResumable: true,
      totalBytes: 1024,
    });
    await act(async () => {
      root.render(createElement(MediaDownloadErrorNotice, { download: discardingNotice }));
    });
    expect(container.querySelector<HTMLButtonElement>("[data-media-download-resume='true']")?.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>("[data-media-download-discard='true']")?.disabled).toBe(true);
  });

  it("renders Copy file only for downloaded files with matching clientId and handles success and error states", async () => {
    const copyFile = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { copyMediaDownloadFile: copyFile },
    });
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    // Absent when clientId is omitted.
    await act(async () => {
      root.render(createElement(MediaDownloadActions, {
        download: makeDownloadController(),
      }));
    });
    expect(container.querySelector("[data-media-copy-file='true']")).toBeNull();

    // Absent when showCopyFile={false}.
    await act(async () => {
      root.render(createElement(MediaDownloadActions, {
        clientId: "client-1",
        download: makeDownloadController(),
        showCopyFile: false,
      }));
    });
    expect(container.querySelector("[data-media-copy-file='true']")).toBeNull();

    // Absent when not downloaded.
    await act(async () => {
      root.render(createElement(MediaDownloadActions, {
        clientId: "client-1",
        download: makeDownloadController({
          downloadStatus: {
            downloaded: false,
            downloadedAt: null,
            filename: null,
            localUrl: null,
            size: null,
          },
        }),
      }));
    });
    expect(container.querySelector("[data-media-copy-file='true']")).toBeNull();

    // Absent when mediaKey belongs to a different client.
    await act(async () => {
      root.render(createElement(MediaDownloadActions, {
        clientId: "client-2",
        download: makeDownloadController(),
      }));
    });
    expect(container.querySelector("[data-media-copy-file='true']")).toBeNull();

    // Present when downloaded with matching clientId; clicking copies file and shows feedback.
    const controller = makeDownloadController();
    await act(async () => {
      root.render(createElement(MediaDownloadActions, {
        clientId: "client-1",
        copyFileDataAttributes: { "data-custom-copy-file": "true" },
        download: controller,
      }));
    });
    const copyBtn = container.querySelector<HTMLButtonElement>("[data-media-copy-file='true'][data-custom-copy-file='true']");
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.getAttribute("aria-label")).toBe("Copy file");

    await act(async () => {
      copyBtn?.click();
      await Promise.resolve();
    });
    expect(copyFile).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey: controller.mediaKey,
    });
    await vi.waitFor(() => {
      expect(copyBtn?.getAttribute("aria-label")).toBe("Copied to clipboard");
    });

    // Missing error invalidates downloaded status and shows specific toast.
    copyFile.mockRejectedValueOnce(new Error("Error: [missing] Media download not found"));
    await act(async () => {
      copyBtn?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(controller.handleInvalidateDownloaded).toHaveBeenCalledTimes(1);
      expect(toastErrorSpy).toHaveBeenCalledWith("File is no longer available on disk.");
    });

    // Unsupported platform error shows specific toast without invalidating downloaded status.
    copyFile.mockRejectedValueOnce(
      new Error("Error: [unsupported_platform] Copying files to the clipboard is not supported on this platform."),
    );
    await act(async () => {
      copyBtn?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith(
        "Copying files to the clipboard is not supported on this platform.",
      );
    });
    expect(controller.handleInvalidateDownloaded).toHaveBeenCalledTimes(1);

    // Generic clipboard error shows standard copy failed toast without invalidating.
    copyFile.mockRejectedValueOnce(new Error("Error: [clipboard_failed] Could not copy file to clipboard"));
    await act(async () => {
      copyBtn?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith("Could not copy to clipboard. Please try again.");
    });
    expect(controller.handleInvalidateDownloaded).toHaveBeenCalledTimes(1);

    // Double-click guard and disabled state while in flight, plus disabled when download.isBusy.
    let resolvePending!: (value: { ok: true }) => void;
    copyFile.mockReset();
    copyFile.mockReturnValueOnce(new Promise<{ ok: true }>((resolve) => {
      resolvePending = resolve;
    }));
    await act(async () => {
      copyBtn?.click();
      copyBtn?.click();
      await Promise.resolve();
    });
    expect(copyFile).toHaveBeenCalledTimes(1);
    expect(copyBtn?.disabled).toBe(true);
    expect(copyBtn?.getAttribute("aria-label")).toBe("Copying file...");

    await act(async () => {
      resolvePending({ ok: true });
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(copyBtn?.disabled).toBe(false);
      expect(copyBtn?.getAttribute("aria-label")).toBe("Copied to clipboard");
    });

    await act(async () => {
      root.render(createElement(MediaDownloadActions, {
        clientId: "client-1",
        download: makeDownloadController({ isBusy: true }),
      }));
    });
    expect(container.querySelector<HTMLButtonElement>("[data-media-copy-file='true']")?.disabled).toBe(true);

    // Absent when Electron copyMediaDownloadFile API is unavailable.
    Reflect.deleteProperty(window, "electronAPI");
    await act(async () => {
      root.render(createElement(MediaDownloadActions, {
        clientId: "client-1",
        download: makeDownloadController(),
      }));
    });
    expect(container.querySelector("[data-media-copy-file='true']")).toBeNull();
  });
});
