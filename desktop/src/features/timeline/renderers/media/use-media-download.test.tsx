// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  MediaDownloadFinishedEvent,
  MediaDownloadProgressEvent,
} from "@/core/platform/media-downloads";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import {
  clearMediaDownloadsForClient,
  resetMediaDownloadStore,
  useMediaDownload,
  type MediaDownloadController,
} from "./use-media-download";

const progressListeners = new Set<(event: MediaDownloadProgressEvent) => void>();
const finishedListeners = new Set<(event: MediaDownloadFinishedEvent) => void>();

const platformMocks = vi.hoisted(() => ({
  cancelMediaDownload: vi.fn(),
  discardResumableMediaDownload: vi.fn(),
  getMediaDownloadStatus: vi.fn(),
  listActiveMediaDownloads: vi.fn(),
  listResumableMediaDownloads: vi.fn(),
  onMediaDownloadFinished: vi.fn(),
  onMediaDownloadProgress: vi.fn(),
  openMediaDownload: vi.fn(),
  sanitizeDownloadFilename: vi.fn((name: string) => name),
  showMediaDownload: vi.fn(),
  startMediaDownload: vi.fn(),
}));

vi.mock("@/core/platform/media-downloads", () => platformMocks);

function emitProgress(event: MediaDownloadProgressEvent): void {
  for (const listener of progressListeners) listener(event);
}

function emitFinished(event: MediaDownloadFinishedEvent): void {
  for (const listener of finishedListeners) listener(event);
}

describe("useMediaDownload client clear and workspace switch reset", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.resetAllMocks();
    progressListeners.clear();
    finishedListeners.clear();
    resetMediaDownloadStore();

    platformMocks.getMediaDownloadStatus.mockResolvedValue({
      downloaded: false,
      downloadedAt: null,
      filename: null,
      localUrl: null,
      size: null,
    });
    platformMocks.listActiveMediaDownloads.mockResolvedValue([]);
    platformMocks.listResumableMediaDownloads.mockResolvedValue([]);
    platformMocks.sanitizeDownloadFilename.mockImplementation((name: string) => name);
    platformMocks.onMediaDownloadProgress.mockImplementation((cb: (event: MediaDownloadProgressEvent) => void) => {
      progressListeners.add(cb);
      return () => {
        progressListeners.delete(cb);
      };
    });
    platformMocks.onMediaDownloadFinished.mockImplementation((cb: (event: MediaDownloadFinishedEvent) => void) => {
      finishedListeners.add(cb);
      return () => {
        finishedListeners.delete(cb);
      };
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetMediaDownloadStore();
  });

  it("clearMediaDownloadsForClient removes only that client's entries and keeps IPC listeners attached", async () => {
    let c1!: MediaDownloadController;
    let c2!: MediaDownloadController;

    function Host() {
      c1 = useMediaDownload({
        clientId: "client-1",
        filename: "one.bin",
        size: 1000,
        url: "mxc://example.org/one",
      });
      c2 = useMediaDownload({
        clientId: "client-2",
        filename: "two.bin",
        size: 2000,
        url: "mxc://example.org/two",
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Host));
    });
    await vi.waitFor(async () => {
      await act(async () => {
        await Promise.resolve();
      });
      expect(c1.mediaKey).not.toBeNull();
      expect(c2.mediaKey).not.toBeNull();
      expect(c1.statusReady).toBe(true);
      expect(c2.statusReady).toBe(true);
    });

    const key1 = c1.mediaKey!;
    const key2 = c2.mediaKey!;
    expect(progressListeners.size).toBe(1);
    expect(finishedListeners.size).toBe(1);

    await act(async () => {
      emitProgress({
        bytesReceived: 250,
        downloadId: "dl-1",
        mediaKey: key1,
        phase: "downloading",
        totalBytes: 1000,
      });
      emitProgress({
        bytesReceived: 500,
        downloadId: "dl-2",
        mediaKey: key2,
        phase: "downloading",
        totalBytes: 2000,
      });
    });

    expect(c1.downloadState).toBe("downloading");
    expect(c2.downloadState).toBe("downloading");

    await act(async () => {
      clearMediaDownloadsForClient("client-1");
    });

    expect(c1.downloadState).toBe("idle");
    expect(c2.downloadState).toBe("downloading");
    expect(progressListeners.size).toBe(1);
    expect(finishedListeners.size).toBe(1);

    // IPC listeners remain active and continue delivering events for client-2.
    await act(async () => {
      emitFinished({
        downloadId: "dl-2",
        filename: "two.bin",
        localUrl: "tungstn-media-download://local/two",
        mediaKey: key2,
        size: 2000,
        state: "completed",
      });
    });
    expect(c2.downloadState).toBe("completed");
  });

  it("workspace reset clears entries while preserving active IPC listeners for mounted hooks and detaches when unmounted", async () => {
    let controller!: MediaDownloadController;

    function Host() {
      controller = useMediaDownload({
        clientId: "client-1",
        filename: "clip.mp4",
        size: 4000,
        url: "mxc://example.org/clip",
      });
      return null;
    }

    await act(async () => {
      root.render(createElement(Host));
    });
    await vi.waitFor(async () => {
      await act(async () => {
        await Promise.resolve();
      });
      expect(controller.mediaKey).not.toBeNull();
      expect(controller.statusReady).toBe(true);
    });

    const mediaKey = controller.mediaKey!;
    await act(async () => {
      emitProgress({
        bytesReceived: 1000,
        downloadId: "dl-clip",
        mediaKey,
        phase: "downloading",
        totalBytes: 4000,
      });
    });
    expect(controller.downloadState).toBe("downloading");
    expect(progressListeners.size).toBe(1);
    expect(finishedListeners.size).toBe(1);

    // Workspace switch clears entries, keeps IPC listeners attached while hook stays mounted.
    await act(async () => {
      resetRegisteredActiveWorkspaceState();
    });
    expect(controller.downloadState).toBe("idle");
    expect(progressListeners.size).toBe(1);
    expect(finishedListeners.size).toBe(1);

    // Subsequent IPC progress still updates the mounted hook without re-subscribing.
    await act(async () => {
      emitProgress({
        bytesReceived: 2000,
        downloadId: "dl-clip-2",
        mediaKey,
        phase: "downloading",
        totalBytes: 4000,
      });
    });
    expect(controller.downloadState).toBe("downloading");
    expect(controller.bytesReceived).toBe(2000);

    // Unmounting detaches IPC listeners cleanly.
    await act(async () => {
      root.unmount();
    });
    expect(progressListeners.size).toBe(0);
    expect(finishedListeners.size).toBe(0);
  });
});
