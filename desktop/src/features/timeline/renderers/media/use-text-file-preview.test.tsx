// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import type { MediaDownloadController } from "./use-media-download";
import { TEXT_FILE_PREVIEW_LIMIT, type TextFilePreview } from "./text-file-preview";
import {
  PREVIEW_CACHE_MAX_CHARS,
  clearTextFilePreviewsForClient,
  getTextFilePreviewCacheStatsForTests,
  resetTextFilePreviews,
  useTextFilePreview,
} from "./use-text-file-preview";

const mocks = vi.hoisted(() => ({
  fetchPlayableMediaBytes: vi.fn(),
  readMediaDownload: vi.fn(),
}));

vi.mock("./media-download-service", async () => {
  const actual = await vi.importActual<typeof import("./media-download-service")>(
    "./media-download-service",
  );
  return {
    ...actual,
    fetchPlayableMediaBytes: (...args: unknown[]) => mocks.fetchPlayableMediaBytes(...args),
  };
});

vi.mock("@/core/platform/media-downloads", () => ({
  readMediaDownload: (...args: unknown[]) => mocks.readMediaDownload(...args),
}));

function makeDownload(overrides: Partial<MediaDownloadController> = {}): MediaDownloadController {
  return {
    bytesPerSecond: null,
    bytesReceived: 0,
    downloadFailed: false,
    downloadId: null,
    downloadProgress: 0,
    downloadState: "idle",
    downloadStatus: {
      downloaded: false,
      downloadedAt: null,
      filename: null,
      localUrl: null,
      size: null,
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
    mediaKey: null,
    progressPercent: 0,
    retryAfterMs: null,
    retryCountdownSeconds: null,
    showProgress: false,
    statusReady: true,
    totalBytes: null,
    unavailable: false,
    ...overrides,
  };
}

function encodeText(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

describe("useTextFilePreview cache bounds and client/workspace cleanup", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: TextFilePreview | null;

  function Harness({
    clientId,
    url,
    size = TEXT_FILE_PREVIEW_LIMIT,
  }: {
    clientId: string;
    url: string;
    size?: number;
  }) {
    latest = useTextFilePreview({
      clientId,
      enabled: true,
      download: makeDownload(),
      size,
      url,
    });
    return null;
  }

  beforeEach(() => {
    vi.resetAllMocks();
    resetTextFilePreviews();
    latest = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetTextFilePreviews();
  });

  async function loadPreview(clientId: string, url: string): Promise<void> {
    await act(async () => {
      root.render(createElement(Harness, { clientId, url }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("enforces PREVIEW_CACHE_MAX_CHARS via LRU eviction and refreshes recency on cache hits", async () => {
    const chunkText = "a".repeat(TEXT_FILE_PREVIEW_LIMIT);
    mocks.fetchPlayableMediaBytes.mockImplementation(async ({ url }: { url: string }) => ({
      bytes: encodeText(`${url.slice(-4)}${chunkText.slice(4)}`),
      mimeType: "text/plain",
    }));

    // 4 MiB / 64 KiB = 64 max-size previews fit cleanly in the char budget.
    const maxAtFullSize = Math.floor(PREVIEW_CACHE_MAX_CHARS / TEXT_FILE_PREVIEW_LIMIT);
    for (let i = 0; i < maxAtFullSize; i += 1) {
      await loadPreview("client-1", `mxc://example/file-${String(i).padStart(4, "0")}`);
    }
    expect(getTextFilePreviewCacheStatsForTests().entries).toBe(maxAtFullSize);
    expect(getTextFilePreviewCacheStatsForTests().totalChars).toBe(PREVIEW_CACHE_MAX_CHARS);

    const callsBeforeHit = mocks.fetchPlayableMediaBytes.mock.calls.length;
    // Touch file-0000 via cache hit so file-0001 becomes the oldest entry.
    await loadPreview("client-1", "mxc://example/file-0000");
    expect(mocks.fetchPlayableMediaBytes).toHaveBeenCalledTimes(callsBeforeHit);

    // Loading one more full-size file evicts file-0001 and keeps totalChars <= PREVIEW_CACHE_MAX_CHARS.
    await loadPreview("client-1", "mxc://example/file-9999");
    expect(getTextFilePreviewCacheStatsForTests().totalChars).toBeLessThanOrEqual(
      PREVIEW_CACHE_MAX_CHARS,
    );
    expect(getTextFilePreviewCacheStatsForTests().entries).toBe(maxAtFullSize);

    // file-0000 is still cached (no new fetch), while file-0001 was evicted (triggers a fetch).
    const callsAfterOverflow = mocks.fetchPlayableMediaBytes.mock.calls.length;
    await loadPreview("client-1", "mxc://example/file-0000");
    expect(mocks.fetchPlayableMediaBytes).toHaveBeenCalledTimes(callsAfterOverflow);

    await loadPreview("client-1", "mxc://example/file-0001");
    expect(mocks.fetchPlayableMediaBytes).toHaveBeenCalledTimes(callsAfterOverflow + 1);
  });

  it("clearTextFilePreviewsForClient removes only that client's previews and fences in-flight fetches", async () => {
    let resolveInFlight!: (value: { bytes: ArrayBuffer; mimeType: string }) => void;

    mocks.fetchPlayableMediaBytes.mockImplementation(({ clientId, url }: { clientId: string; url: string }) => {
      if (clientId === "client-1" && url === "mxc://example/inflight") {
        return new Promise((resolve) => {
          resolveInFlight = resolve;
        });
      }
      return Promise.resolve({
        bytes: encodeText(`content:${clientId}:${url}`),
        mimeType: "text/plain",
      });
    });

    await loadPreview("client-1", "mxc://example/c1-cached");
    await loadPreview("client-2", "mxc://example/c2-cached");
    expect(getTextFilePreviewCacheStatsForTests().entries).toBe(2);

    // Start an in-flight preview fetch for client-1.
    await act(async () => {
      root.render(createElement(Harness, { clientId: "client-1", url: "mxc://example/inflight" }));
      await Promise.resolve();
    });

    clearTextFilePreviewsForClient("client-1");
    expect(getTextFilePreviewCacheStatsForTests().entries).toBe(1);

    // Late resolution for removed client-1 must NOT repopulate the cache.
    await act(async () => {
      resolveInFlight({ bytes: encodeText("stale secret text"), mimeType: "text/plain" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getTextFilePreviewCacheStatsForTests().entries).toBe(1);
    expect(latest).toBeNull();

    // client-2's preview stays cached (zero new fetches), while client-1 must re-fetch.
    const callsBeforeCheck = mocks.fetchPlayableMediaBytes.mock.calls.length;
    await loadPreview("client-2", "mxc://example/c2-cached");
    expect(mocks.fetchPlayableMediaBytes).toHaveBeenCalledTimes(callsBeforeCheck);
    expect(latest?.text).toBe("content:client-2:mxc://example/c2-cached");

    await loadPreview("client-1", "mxc://example/c1-cached");
    expect(mocks.fetchPlayableMediaBytes).toHaveBeenCalledTimes(callsBeforeCheck + 1);
  });

  it("resets previews and fences in-flight fetches on workspace reset", async () => {
    let resolveInFlight!: (value: { bytes: ArrayBuffer; mimeType: string }) => void;

    mocks.fetchPlayableMediaBytes
      .mockResolvedValueOnce({ bytes: encodeText("cached-before-reset"), mimeType: "text/plain" })
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveInFlight = resolve; }),
      );

    await loadPreview("client-1", "mxc://example/cached");
    expect(getTextFilePreviewCacheStatsForTests().entries).toBe(1);
    expect(getTextFilePreviewCacheStatsForTests().totalChars).toBe("cached-before-reset".length);

    await act(async () => {
      root.render(createElement(Harness, { clientId: "client-1", url: "mxc://example/inflight-reset" }));
      await Promise.resolve();
    });

    resetRegisteredActiveWorkspaceState();
    expect(getTextFilePreviewCacheStatsForTests()).toEqual({ entries: 0, totalChars: 0 });

    await act(async () => {
      resolveInFlight({ bytes: encodeText("stale-after-reset"), mimeType: "text/plain" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getTextFilePreviewCacheStatsForTests()).toEqual({ entries: 0, totalChars: 0 });
    expect(latest).toBeNull();
  });
});
