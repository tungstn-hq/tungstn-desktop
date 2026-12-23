import { EventEmitter } from "node:events";
import type { ClientRequest } from "electron";
import { CancellationToken } from "electron-updater";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor";
import { FileWithEmbeddedBlockMapDifferentialDownloader } from "electron-updater/out/differentialDownloader/FileWithEmbeddedBlockMapDifferentialDownloader";
import { expect, it, vi } from "vitest";

it("aborts the updater's redirected block map request and skips further ranges after cancellation", async () => {
  function pendingRequest() {
    const events = new EventEmitter();
    return Object.assign(events, { end: vi.fn(() => events.emit("close")), abort: vi.fn(() => events.emit("abort")) });
  }
  const release = pendingRequest();
  const asset = pendingRequest();
  const executor = new ElectronHttpExecutor();
  const createRequest = vi.spyOn(executor, "createRequest")
    .mockReturnValueOnce(release as unknown as ClientRequest)
    .mockReturnValueOnce(asset as unknown as ClientRequest);
  const cancellationToken = new CancellationToken();
  const downloader = new FileWithEmbeddedBlockMapDifferentialDownloader({ size: 1000, blockMapSize: 100, sha512: "" }, executor, {
    oldFile: "installed", newFile: "pending", newUrl: new URL("https://example.com/releases/update.AppImage"),
    requestHeaders: null, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, cancellationToken,
  });

  const downloading = downloader.download();
  // Electron 44 closes the outgoing writable before the redirect or response arrives.
  release.emit("redirect", 302, "GET", "https://assets.example.com/update.AppImage");
  expect(asset.end).toHaveBeenCalledOnce();
  expect(cancellationToken.listenerCount("cancel")).toBe(1);
  cancellationToken.cancel();
  await expect(downloading).rejects.toThrow("cancelled");
  expect(asset.abort).toHaveBeenCalledOnce();
  expect(cancellationToken.listenerCount("cancel")).toBe(0);
  await expect(downloader.download()).rejects.toThrow("cancelled");
  expect(createRequest).toHaveBeenCalledTimes(2);
});
