// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cancelMediaDownload,
  emptyMediaDownloadStatus,
  getMediaDownloadStatus,
  listActiveMediaDownloads,
  onMediaDownloadFinished,
  onMediaDownloadProgress,
  openMediaDownload,
  readMediaDownload,
  showMediaDownload,
  startMediaDownload,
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
  });

  it("forwards start, cancel, active list, status, read, open, and reveal calls to Electron", async () => {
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
    const getStatus = vi.fn().mockResolvedValue(status);
    const open = vi.fn().mockResolvedValue({ ok: true });
    const show = vi.fn().mockResolvedValue({ ok: true });
    const read = vi.fn().mockResolvedValue({
      ok: true,
      data: "ZGF0YQ==",
      mimeType: "image/png",
    });
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        cancelMediaDownload: cancel,
        getMediaDownloadStatus: getStatus,
        listActiveMediaDownloads: listActive,
        openMediaDownload: open,
        readMediaDownload: read,
        showMediaDownload: show,
        startMediaDownload: start,
      },
    });

    await expect(
      startMediaDownload({
        clientId: "client-1",
        filename: "video.mp4",
        mediaKey: "client-1~sha256:" + "a".repeat(64),
        url: "mxc://example.org/video",
      }),
    ).resolves.toMatchObject({
      downloadId: "11111111-1111-4111-8111-111111111111",
      state: "queued",
    });
    await expect(
      cancelMediaDownload({ clientId: "client-1", downloadId: "11111111-1111-4111-8111-111111111111" }),
    ).resolves.toEqual({ ok: true });
    await expect(listActiveMediaDownloads({ clientId: "client-1" })).resolves.toHaveLength(1);
    await expect(getMediaDownloadStatus("media-1")).resolves.toEqual(status);
    await expect(openMediaDownload("media-1")).resolves.toEqual({ ok: true });
    await expect(showMediaDownload("media-1")).resolves.toEqual({ ok: true });
    await expect(readMediaDownload("media-1")).resolves.toMatchObject({
      ok: true,
      data: "ZGF0YQ==",
    });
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
