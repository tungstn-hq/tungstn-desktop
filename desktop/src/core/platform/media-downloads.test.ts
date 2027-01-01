// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClipboardImageError, isClipboardImageError } from "./clipboard";
import {
  canCopyMediaDownloadFile,
  canCopyMediaDownloadImage,
  canStartMediaDownloadDrag,
  cancelMediaDownload,
  copyMediaDownloadFile,
  copyMediaDownloadImage,
  discardResumableMediaDownload,
  emptyMediaDownloadStatus,
  getMediaDownloadStatus,
  isMediaDownloadCopyFileUnsupportedError,
  isMediaDownloadMissingError,
  listActiveMediaDownloads,
  listResumableMediaDownloads,
  MediaDownloadCopyFileUnsupportedError,
  MediaDownloadMissingError,
  onMediaDownloadFinished,
  onMediaDownloadProgress,
  openMediaDownload,
  readMediaDownload,
  showMediaDownload,
  startMediaDownload,
  startMediaDownloadDrag,
} from "./media-downloads";

describe("media download platform service", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "electronAPI");
  });

  it("returns predictable unsupported results outside Electron", async () => {
    await expect(getMediaDownloadStatus("media-1")).resolves.toEqual(
      emptyMediaDownloadStatus(),
    );
    await expect(openMediaDownload("media-1")).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("unavailable"),
    });
    await expect(showMediaDownload("media-1")).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("unavailable"),
    });
    await expect(readMediaDownload("media-1")).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining("unavailable"),
    });
    await expect(
      startMediaDownload({
        clientId: "client-1",
        filename: "file.bin",
        mediaKey: "client-1~sha256:" + "a".repeat(64),
        url: "mxc://example.org/media",
      }),
    ).resolves.toMatchObject({
      code: "internal",
      state: "failed",
    });
    await expect(
      cancelMediaDownload({ clientId: "client-1", downloadId: "dl-1" }),
    ).resolves.toEqual({ ok: false });
    await expect(
      listActiveMediaDownloads({ clientId: "client-1" }),
    ).resolves.toEqual([]);
    await expect(
      listResumableMediaDownloads({ clientId: "client-1" }),
    ).resolves.toEqual([]);
    await expect(
      discardResumableMediaDownload({
        clientId: "client-1",
        mediaKey: `client-1~sha256:${"a".repeat(64)}`,
      }),
    ).resolves.toEqual({ ok: false });
    expect(canCopyMediaDownloadFile()).toBe(false);
    expect(canCopyMediaDownloadImage()).toBe(false);
    expect(canStartMediaDownloadDrag()).toBe(false);
    expect(
      startMediaDownloadDrag({
        clientId: "client-1",
        mediaKey: `client-1~sha256:${"a".repeat(64)}`,
      }),
    ).toBe(false);
    await expect(
      copyMediaDownloadFile({
        clientId: "client-1",
        mediaKey: `client-1~sha256:${"a".repeat(64)}`,
      }),
    ).rejects.toThrow("unavailable");
    await expect(
      copyMediaDownloadImage({
        clientId: "client-1",
        mediaKey: `client-1~sha256:${"a".repeat(64)}`,
      }),
    ).rejects.toThrow("unavailable");
  });

  it("forwards start, cancel, active list, status, read, copy image, drag, open, and reveal calls to Electron", async () => {
    const status = {
      downloaded: true,
      downloadedAt: 12,
      filename: "file.png",
      localUrl: "tungstn-media-download://local/media-1",
      size: 123,
    };
    const start = vi.fn().mockResolvedValue({
      downloadId: "11111111-1111-4111-8111-111111111111",
      state: "queued",
    });
    const cancel = vi.fn().mockResolvedValue({ ok: true });
    const listActive = vi.fn().mockResolvedValue([
      {
        bytesReceived: 512,
        cancelling: false,
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "video.mp4",
        mediaKey: "client-1~sha256:" + "a".repeat(64),
        phase: "downloading",
        totalBytes: 1024,
      },
    ]);
    const resumableItems = [
      {
        bytesReceived: 256,
        filename: "video.mp4",
        mediaKey: "client-1~sha256:" + "b".repeat(64),
        totalBytes: 1024,
        updatedAtMs: 123456,
      },
    ];
    const listResumable = vi.fn().mockResolvedValue(resumableItems);
    const discardResumable = vi.fn().mockResolvedValue({ ok: true });
    const getStatus = vi.fn().mockResolvedValue(status);
    const open = vi.fn().mockResolvedValue({ ok: true });
    const show = vi.fn().mockResolvedValue({ ok: true });
    const readBytes = new TextEncoder().encode("data");
    const read = vi.fn().mockResolvedValue({
      ok: true,
      bytes: readBytes,
      mimeType: "image/png",
    });
    const copyFile = vi.fn().mockResolvedValue({ ok: true });
    const copyImage = vi.fn().mockResolvedValue(undefined);
    const electronApi = {
      cancelMediaDownload: cancel,
      copyMediaDownloadFile: copyFile,
      copyMediaDownloadImage: copyImage,
      discardResumableMediaDownload: discardResumable,
      getMediaDownloadStatus: getStatus,
      listActiveMediaDownloads: listActive,
      listResumableMediaDownloads: listResumable,
      openMediaDownload: open,
      readMediaDownload: read,
      showMediaDownload: show,
      startMediaDownload: start,
      startMediaDownloadDrag: vi.fn(function startMediaDownloadDrag(this: unknown) {
        expect(this).toBe(electronApi);
      }),
    };
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: electronApi,
    });

    await expect(
      startMediaDownload({
        clientId: "client-1",
        discardPartial: true,
        filename: "video.mp4",
        mediaKey: "client-1~sha256:" + "a".repeat(64),
        url: "mxc://example.org/video",
      }),
    ).resolves.toMatchObject({
      downloadId: "11111111-1111-4111-8111-111111111111",
      state: "queued",
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      discardPartial: true,
    }));
    await expect(
      cancelMediaDownload({ clientId: "client-1", downloadId: "11111111-1111-4111-8111-111111111111" }),
    ).resolves.toEqual({ ok: true });
    await expect(listActiveMediaDownloads({ clientId: "client-1" })).resolves.toHaveLength(1);
    await expect(listResumableMediaDownloads({ clientId: "client-1" })).resolves.toEqual(resumableItems);
    expect(listResumable).toHaveBeenCalledWith({ clientId: "client-1" });
    await expect(
      discardResumableMediaDownload({
        clientId: "client-1",
        mediaKey: "client-1~sha256:" + "b".repeat(64),
      }),
    ).resolves.toEqual({ ok: true });
    expect(discardResumable).toHaveBeenCalledWith({
      clientId: "client-1",
      mediaKey: "client-1~sha256:" + "b".repeat(64),
    });
    await expect(getMediaDownloadStatus("media-1")).resolves.toEqual(status);
    expect(getStatus).toHaveBeenLastCalledWith("media-1");
    await expect(getMediaDownloadStatus("media-1", null)).resolves.toEqual(status);
    expect(getStatus).toHaveBeenLastCalledWith("media-1");
    await expect(getMediaDownloadStatus("media-1", "")).resolves.toEqual(status);
    expect(getStatus).toHaveBeenLastCalledWith("media-1");
    await expect(getMediaDownloadStatus("media-1", "media-1")).resolves.toEqual(status);
    expect(getStatus).toHaveBeenLastCalledWith("media-1");
    await expect(getMediaDownloadStatus("media-1", "legacy-media-1")).resolves.toEqual(status);
    expect(getStatus).toHaveBeenLastCalledWith("media-1", "legacy-media-1");
    await expect(openMediaDownload("media-1")).resolves.toEqual({ ok: true });
    await expect(showMediaDownload("media-1")).resolves.toEqual({ ok: true });
    await expect(readMediaDownload("media-1")).resolves.toMatchObject({
      ok: true,
      bytes: readBytes,
    });
    expect(canCopyMediaDownloadFile()).toBe(true);
    expect(canCopyMediaDownloadImage()).toBe(true);
    expect(canStartMediaDownloadDrag()).toBe(true);
    const copyOptions = {
      clientId: "client-1",
      mediaKey: `client-1~sha256:${"a".repeat(64)}`,
    };
    await expect(copyMediaDownloadFile(copyOptions)).resolves.toEqual({ ok: true });
    expect(copyFile).toHaveBeenCalledExactlyOnceWith(copyOptions);
    await expect(copyMediaDownloadImage(copyOptions)).resolves.toEqual({
      animatedFrameOnly: false,
    });
    expect(copyImage).toHaveBeenCalledExactlyOnceWith(copyOptions);

    copyImage.mockResolvedValueOnce({ animatedFrameOnly: true });
    await expect(copyMediaDownloadImage(copyOptions)).resolves.toEqual({
      animatedFrameOnly: true,
    });

    expect(startMediaDownloadDrag(copyOptions)).toBe(true);
    expect(electronApi.startMediaDownloadDrag).toHaveBeenCalledExactlyOnceWith(copyOptions);
  });

  it("normalizes [missing] and tagged RemoteImageError failures from copyMediaDownloadImage", async () => {
    const copyImage = vi.fn();
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { copyMediaDownloadImage: copyImage },
    });
    const copyOptions = {
      clientId: "client-1",
      mediaKey: `client-1~sha256:${"a".repeat(64)}`,
    };

    copyImage.mockRejectedValueOnce(
      new Error("Error invoking remote method 'media-download-copy-image': Error: [missing] Media download not found"),
    );
    let missingErr: unknown;
    try {
      await copyMediaDownloadImage(copyOptions);
    } catch (error) {
      missingErr = error;
    }
    expect(isMediaDownloadMissingError(missingErr)).toBe(true);
    expect(missingErr).toBeInstanceOf(MediaDownloadMissingError);

    copyImage.mockRejectedValueOnce(
      new Error("Error invoking remote method 'media-download-copy-image': RemoteImageError: [clipboard_png_too_large] Clipboard image exceeds byte limit when encoded as PNG"),
    );
    let pngTooLargeErr: unknown;
    try {
      await copyMediaDownloadImage(copyOptions);
    } catch (error) {
      pngTooLargeErr = error;
    }
    expect(isClipboardImageError(pngTooLargeErr)).toBe(true);
    expect(pngTooLargeErr).toBeInstanceOf(ClipboardImageError);
    expect((pngTooLargeErr as ClipboardImageError).code).toBe("clipboard_png_too_large");

    copyImage.mockRejectedValueOnce(
      new Error("Error invoking remote method 'media-download-copy-image': RemoteImageError: [input_too_large] Image exceeds byte limit"),
    );
    let inputTooLargeErr: unknown;
    try {
      await copyMediaDownloadImage(copyOptions);
    } catch (error) {
      inputTooLargeErr = error;
    }
    expect(isClipboardImageError(inputTooLargeErr)).toBe(true);
    expect((inputTooLargeErr as ClipboardImageError).code).toBe("input_too_large");
  });

  it("normalizes [missing], [unsupported_platform], and generic errors from copyMediaDownloadFile", async () => {
    const copyFile = vi.fn();
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { copyMediaDownloadFile: copyFile },
    });
    const copyOptions = {
      clientId: "client-1",
      mediaKey: `client-1~sha256:${"a".repeat(64)}`,
    };

    copyFile.mockRejectedValueOnce(
      new Error("Error invoking remote method 'media-download-copy-file': Error: [missing] Media download not found"),
    );
    let missingErr: unknown;
    try {
      await copyMediaDownloadFile(copyOptions);
    } catch (error) {
      missingErr = error;
    }
    expect(isMediaDownloadMissingError(missingErr)).toBe(true);
    expect(missingErr).toBeInstanceOf(MediaDownloadMissingError);

    copyFile.mockRejectedValueOnce(
      new Error("Error invoking remote method 'media-download-copy-file': Error: [unsupported_platform] Copying files to the clipboard is not supported on this platform."),
    );
    let unsupportedErr: unknown;
    try {
      await copyMediaDownloadFile(copyOptions);
    } catch (error) {
      unsupportedErr = error;
    }
    expect(isMediaDownloadCopyFileUnsupportedError(unsupportedErr)).toBe(true);
    expect(unsupportedErr).toBeInstanceOf(MediaDownloadCopyFileUnsupportedError);

    copyFile.mockRejectedValueOnce(
      new Error("Error invoking remote method 'media-download-copy-file': Error: [clipboard_failed] Could not copy file to clipboard"),
    );
    await expect(copyMediaDownloadFile(copyOptions)).rejects.toThrow("Could not copy file to clipboard.");

    copyFile.mockRejectedValueOnce("unexpected non-error");
    await expect(copyMediaDownloadFile(copyOptions)).rejects.toThrow("Could not copy file to clipboard.");
  });

  it("returns no-op subscriptions outside Electron", () => {
    const progressCb = vi.fn();
    const finishedCb = vi.fn();
    const unsubProgress = onMediaDownloadProgress(progressCb);
    const unsubFinished = onMediaDownloadFinished(finishedCb);

    expect(typeof unsubProgress).toBe("function");
    expect(typeof unsubFinished).toBe("function");
    unsubProgress();
    unsubFinished();
    expect(progressCb).not.toHaveBeenCalled();
    expect(finishedCb).not.toHaveBeenCalled();
  });
});
