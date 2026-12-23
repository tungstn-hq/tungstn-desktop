// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emptyMediaDownloadStatus,
  getMediaDownloadStatus,
  onMediaDownloadFinished,
  openMediaDownload,
  readMediaDownload,
  showMediaDownload,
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
  });

  it("forwards status, read, open, and reveal calls to Electron", async () => {
    const status = {
      downloaded: true,
      downloadedAt: 12,
      filename: "file.png",
      localUrl: "tungstn-media-download://media-1/file.png",
      size: 123,
    };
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
        getMediaDownloadStatus: getStatus,
        openMediaDownload: open,
        readMediaDownload: read,
        showMediaDownload: show,
      },
    });

    await expect(getMediaDownloadStatus("media-1")).resolves.toEqual(status);
    await expect(openMediaDownload("media-1")).resolves.toEqual({ ok: true });
    await expect(showMediaDownload("media-1")).resolves.toEqual({ ok: true });
    await expect(readMediaDownload("media-1")).resolves.toMatchObject({
      ok: true,
      data: "ZGF0YQ==",
    });
  });

  it("returns a no-op subscription outside Electron", () => {
    const callback = vi.fn();
    const unsubscribe = onMediaDownloadFinished(callback);

    expect(typeof unsubscribe).toBe("function");
    unsubscribe();
    expect(callback).not.toHaveBeenCalled();
  });
});
