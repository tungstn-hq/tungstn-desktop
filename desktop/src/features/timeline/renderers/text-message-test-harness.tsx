import { cloneElement, createElement, isValidElement, type ButtonHTMLAttributes } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { clearRemoteAnimatedImageCache } from "../model/remote-animated-image-cache";
import { useTrustedRemoteGifOriginsStore } from "../state/trusted-remote-gif-origins-store";

export const mockFetchMedia = vi.fn();
export const mockFetchMediaSource = vi.fn();
export const mockFetchUrlPreview = vi.fn();
export const mockLoadRemoteAnimatedImage = vi.fn();
export const mockGetMediaDownloadStatus = vi.fn();
export const mockOpenMediaDownload = vi.fn();
export const mockReadMediaDownload = vi.fn();
export const mockRegisterMediaDownloadIntent = vi.fn();
export const mockShowMediaDownload = vi.fn();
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
  mockRegisterMediaDownloadIntent.mockReset();
  mockRegisterMediaDownloadIntent.mockResolvedValue(undefined);
  mockShowMediaDownload.mockReset();
  mockShowMediaDownload.mockResolvedValue({ ok: true });
  mockOpenExternal.mockReset();
  mockClearEmbedSession.mockReset();
  mockClearEmbedSession.mockResolvedValue(undefined);
  mockWriteClipboardImage.mockReset();
  mockWriteClipboardImage.mockResolvedValue(undefined);
}

export function installTextMessageElectronApi(): void {
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: {
      clearEmbedSession: mockClearEmbedSession,
      loadRemoteAnimatedImage: mockLoadRemoteAnimatedImage,
      getMediaDownloadStatus: mockGetMediaDownloadStatus,
      onMediaDownloadFinished: vi.fn(() => () => {}),
      openExternal: mockOpenExternal,
      openMediaDownload: mockOpenMediaDownload,
      readMediaDownload: mockReadMediaDownload,
      registerMediaDownloadIntent: mockRegisterMediaDownloadIntent,
      showMediaDownload: mockShowMediaDownload,
      writeClipboardImage: mockWriteClipboardImage,
    },
  });
}

export function cleanupTextMessageElectronApi(): void {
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
