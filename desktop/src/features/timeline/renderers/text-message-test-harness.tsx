import { cloneElement, createElement, isValidElement, type ButtonHTMLAttributes } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { clearRemoteAnimatedImageCache } from "../model/remote-animated-image-cache";
import { useTrustedRemoteGifOriginsStore } from "../state/trusted-remote-gif-origins-store";
import { resetMediaDownloadStore } from "./media/use-media-download";

export const mockFetchMedia = vi.fn();
export const mockFetchMediaSource = vi.fn();
export const mockFetchUrlPreview = vi.fn();
export const mockLoadRemoteAnimatedImage = vi.fn();
export const mockGetMediaDownloadStatus = vi.fn();
export const mockOpenMediaDownload = vi.fn();
export const mockReadMediaDownload = vi.fn();
export const mockCopyMediaDownloadFile = vi.fn();
export const mockCopyMediaDownloadImage = vi.fn();
export const mockStartMediaDownload = vi.fn();
export const mockCancelMediaDownload = vi.fn();
export const mockListActiveMediaDownloads = vi.fn();
export const mockListResumableMediaDownloads = vi.fn();
export const mockDiscardResumableMediaDownload = vi.fn();
export const mockShowMediaDownload = vi.fn();
export const mockStartMediaDownloadDrag = vi.fn();
export const mockOpenExternal = vi.fn();
export const mockClearEmbedSession = vi.fn();
export const mockWriteClipboardImage = vi.fn();

vi.mock("@/core/bridge/media", () => ({
  fetchMedia: (...args: unknown[]) => mockFetchMedia(...args),
  fetchMediaSource: (...args: unknown[]) => mockFetchMediaSource(...args),
  fetchUrlPreview: (...args: unknown[]) => mockFetchUrlPreview(...args),
}));

vi.mock("@/features/user-info-popover", () => ({
  useUserInfoPopover: () => ({ open: vi.fn() }),
}));

vi.mock("@/components/ui/button", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/ui/button")>(),
  Button: ({
    asChild,
    children,
    ...props
  }: ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) => {
    if (asChild && isValidElement(children)) {
      return cloneElement(children, props);
    }
    return createElement("button", props, children);
  },
}));

export interface TextMessageTestRoot {
  container: HTMLDivElement;
  root: Root;
}

export function createTextMessageTestRoot(): TextMessageTestRoot {
  const container = document.createElement("div");
  document.body.appendChild(container);
  return {
    container,
    root: createRoot(container),
  };
}

export async function cleanupTextMessageTestRoot({ container, root }: TextMessageTestRoot): Promise<void> {
  await act(async () => {
    root.unmount();
  });
  container.remove();
}

export async function flushPromises(count = 4): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

export function resetTextMessageRendererMocks(): void {
  resetMediaDownloadStore();
  clearRemoteAnimatedImageCache();
  useTrustedRemoteGifOriginsStore.setState({ originsByAccount: {} });
  mockFetchMedia.mockReset();
  mockFetchMediaSource.mockReset();
  mockFetchUrlPreview.mockReset();
  mockLoadRemoteAnimatedImage.mockReset();
  mockGetMediaDownloadStatus.mockReset();
  mockGetMediaDownloadStatus.mockResolvedValue({
    downloaded: false,
    downloadedAt: null,
    filename: null,
    localUrl: null,
    size: null,
  });
  mockOpenMediaDownload.mockReset();
  mockOpenMediaDownload.mockResolvedValue({ ok: true });
  mockReadMediaDownload.mockReset();
  mockReadMediaDownload.mockResolvedValue({ ok: false, reason: "missing" });
  mockCopyMediaDownloadFile.mockReset();
  mockCopyMediaDownloadFile.mockResolvedValue({ ok: true });
  mockCopyMediaDownloadImage.mockReset();
  mockCopyMediaDownloadImage.mockResolvedValue({ animatedFrameOnly: false });
  mockStartMediaDownload.mockReset();
  mockStartMediaDownload.mockResolvedValue({
    downloadId: "11111111-1111-4111-8111-111111111111",
    progress: { bytesReceived: 0, phase: "queued", totalBytes: null },
    state: "queued",
  });
  mockCancelMediaDownload.mockReset();
  mockCancelMediaDownload.mockResolvedValue({ ok: true });
  mockListActiveMediaDownloads.mockReset();
  mockListActiveMediaDownloads.mockResolvedValue([]);
  mockListResumableMediaDownloads.mockReset();
  mockListResumableMediaDownloads.mockResolvedValue([]);
  mockDiscardResumableMediaDownload.mockReset();
  mockDiscardResumableMediaDownload.mockResolvedValue({ ok: true });
  mockShowMediaDownload.mockReset();
  mockShowMediaDownload.mockResolvedValue({ ok: true });
  mockStartMediaDownloadDrag.mockReset();
  mockOpenExternal.mockReset();
  mockClearEmbedSession.mockReset();
  mockClearEmbedSession.mockResolvedValue(undefined);
  mockWriteClipboardImage.mockReset();
  mockWriteClipboardImage.mockResolvedValue({ animatedFrameOnly: false });
}

export function installTextMessageElectronApi(): void {
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: {
      cancelMediaDownload: mockCancelMediaDownload,
      clearEmbedSession: mockClearEmbedSession,
      copyMediaDownloadFile: mockCopyMediaDownloadFile,
      copyMediaDownloadImage: mockCopyMediaDownloadImage,
      discardResumableMediaDownload: mockDiscardResumableMediaDownload,
      getMediaDownloadStatus: mockGetMediaDownloadStatus,
      listActiveMediaDownloads: mockListActiveMediaDownloads,
      listResumableMediaDownloads: mockListResumableMediaDownloads,
      loadRemoteAnimatedImage: mockLoadRemoteAnimatedImage,
      onMediaDownloadFinished: vi.fn(() => () => {}),
      onMediaDownloadProgress: vi.fn(() => () => {}),
      openExternal: mockOpenExternal,
      openMediaDownload: mockOpenMediaDownload,
      readMediaDownload: mockReadMediaDownload,
      showMediaDownload: mockShowMediaDownload,
      startMediaDownload: mockStartMediaDownload,
      startMediaDownloadDrag: mockStartMediaDownloadDrag,
      writeClipboardImage: mockWriteClipboardImage,
    },
  });
}

export function cleanupTextMessageElectronApi(): void {
  resetMediaDownloadStore();
  delete (window as { electronAPI?: unknown }).electronAPI;
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

export interface ResizeObserverMockState {
  resizeObserver: typeof ResizeObserver | undefined;
}

export function installResizeObserverMock(): ResizeObserverMockState {
  const state = { resizeObserver: window.ResizeObserver };
  window.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  return state;
}

export function restoreResizeObserverMock(state: ResizeObserverMockState): void {
  if (state.resizeObserver) {
    window.ResizeObserver = state.resizeObserver;
  } else {
    delete (window as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
  }
}
