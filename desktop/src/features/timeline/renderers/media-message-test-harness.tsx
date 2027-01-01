import { cloneElement, createElement, isValidElement, type ButtonHTMLAttributes } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";
import type {
  MediaDownloadFinishedEvent,
  MediaDownloadProgressEvent,
} from "@/core/platform/media-downloads";
import { resetMediaDownloadStore } from "./media/use-media-download";

export const mockFetchMedia = vi.fn();
export const mockFetchMediaSource = vi.fn();
export const mockRegisterEncryptedThumbnailSource = vi.fn();
export const mockStartMediaDownload = vi.fn();
export const mockCancelMediaDownload = vi.fn();
export const mockListActiveMediaDownloads = vi.fn();
export const mockListResumableMediaDownloads = vi.fn();
export const mockDiscardResumableMediaDownload = vi.fn();
export const mockGetMediaDownloadStatus = vi.fn();
export const mockOpenMediaDownload = vi.fn();
export const mockReadMediaDownload = vi.fn();
export const mockCopyMediaDownloadFile = vi.fn();
export const mockCopyMediaDownloadImage = vi.fn();
export const mockShowMediaDownload = vi.fn();
export const mockStartMediaDownloadDrag = vi.fn();
export const mockWriteClipboardImage = vi.fn();
export const mediaDownloadProgressListeners = new Set<(event: MediaDownloadProgressEvent) => void>();
export const mediaDownloadFinishedListeners = new Set<(event: MediaDownloadFinishedEvent) => void>();

vi.mock("@/core/bridge/media", () => ({
  fetchMedia: (...args: unknown[]) => mockFetchMedia(...args),
  fetchMediaSource: (...args: unknown[]) => mockFetchMediaSource(...args),
}));

vi.mock("@/components/ui/button", () => ({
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

export interface MediaRendererTestRoot {
  container: HTMLDivElement;
  root: Root;
}

export function createMediaRendererTestRoot(): MediaRendererTestRoot {
  const container = document.createElement("div");
  document.body.appendChild(container);
  return {
    container,
    root: createRoot(container),
  };
}

export async function cleanupMediaRendererTestRoot({ container, root }: MediaRendererTestRoot): Promise<void> {
  await act(async () => {
    root.unmount();
  });
  container.remove();
}

export function resetMediaRendererMocks(): void {
  resetMediaDownloadStore();
  mockFetchMedia.mockReset();
  mockFetchMedia.mockResolvedValue({
    data: window.btoa("file bytes"),
    mimeType: "application/octet-stream",
  });
  mockFetchMediaSource.mockReset();
  mockFetchMediaSource.mockResolvedValue({
    data: window.btoa("media bytes"),
    mimeType: "application/octet-stream",
  });
  mockRegisterEncryptedThumbnailSource.mockReset();
  mockRegisterEncryptedThumbnailSource.mockResolvedValue({ token: "a".repeat(64) });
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
  mockShowMediaDownload.mockReset();
  mockShowMediaDownload.mockResolvedValue({ ok: true });
  mockStartMediaDownloadDrag.mockReset();
  mockWriteClipboardImage.mockReset();
  mockWriteClipboardImage.mockResolvedValue({ animatedFrameOnly: false });
  mediaDownloadProgressListeners.clear();
  mediaDownloadFinishedListeners.clear();
}

export function installMediaRendererElectronApi(): void {
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: {
      cancelMediaDownload: mockCancelMediaDownload,
      copyMediaDownloadFile: mockCopyMediaDownloadFile,
      copyMediaDownloadImage: mockCopyMediaDownloadImage,
      discardResumableMediaDownload: mockDiscardResumableMediaDownload,
      getMediaDownloadStatus: mockGetMediaDownloadStatus,
      listActiveMediaDownloads: mockListActiveMediaDownloads,
      listResumableMediaDownloads: mockListResumableMediaDownloads,
      onMediaDownloadFinished: vi.fn((callback) => {
        mediaDownloadFinishedListeners.add(callback);
        return () => mediaDownloadFinishedListeners.delete(callback);
      }),
      onMediaDownloadProgress: vi.fn((callback) => {
        mediaDownloadProgressListeners.add(callback);
        return () => mediaDownloadProgressListeners.delete(callback);
      }),
      openExternal: vi.fn(),
      openMediaDownload: mockOpenMediaDownload,
      readMediaDownload: mockReadMediaDownload,
      registerEncryptedThumbnailSource: mockRegisterEncryptedThumbnailSource,
      showMediaDownload: mockShowMediaDownload,
      startMediaDownload: mockStartMediaDownload,
      startMediaDownloadDrag: mockStartMediaDownloadDrag,
      writeClipboardImage: mockWriteClipboardImage,
    },
  });
}

export function cleanupMediaRendererElectronApi(): void {
  resetMediaDownloadStore();
  delete (window as { electronAPI?: unknown }).electronAPI;
}

export class MockResizeObserver {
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

export interface MockPosterImage {
  crossOrigin: string;
  height: number;
  naturalHeight: number;
  naturalWidth: number;
  onerror: (() => void) | null;
  onload: (() => void) | null;
  removeAttribute: (name: string) => void;
  src: string;
  width: number;
}

export function installMockPosterImages(): MockPosterImage[] {
  const posterImages: MockPosterImage[] = [];
  window.Image = vi.fn(function MockImage() {
    const posterImage: MockPosterImage = {
      crossOrigin: "",
      height: 0,
      naturalHeight: 0,
      naturalWidth: 0,
      onerror: null,
      onload: null,
      removeAttribute: vi.fn(),
      src: "",
      width: 0,
    };
    posterImages.push(posterImage);
    return posterImage as unknown as HTMLImageElement;
  }) as unknown as typeof Image;
  return posterImages;
}

export function requireRenderedImage(container: HTMLElement): { image: HTMLImageElement; src: string } {
  const image = container.querySelector<HTMLImageElement>("img");
  expect(image).not.toBeNull();
  const src = image?.getAttribute("src");
  expect(src).toEqual(expect.any(String));
  expect(src).not.toBe("");
  return { image: image!, src: src! };
}

export async function openRenderedImageContextMenu(container: HTMLElement): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLButtonElement>("button[aria-label='View image']");
  expect(trigger).not.toBeNull();

  await act(async () => {
    trigger?.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      button: 2,
      cancelable: true,
      clientX: 16,
      clientY: 16,
    }));
    await Promise.resolve();
  });

  return vi.waitFor(() => {
    const menu = document.querySelector<HTMLElement>("[data-slot='context-menu-content']");
    expect(menu).not.toBeNull();
    return menu!;
  });
}

export async function selectContextMenuItem(selector: string): Promise<HTMLElement> {
  const item = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(selector);
    expect(element).not.toBeNull();
    return element!;
  });

  await act(async () => {
    item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });

  return item;
}

export function emitMediaDownloadProgress(event: MediaDownloadProgressEvent): void {
  for (const listener of mediaDownloadProgressListeners) listener(event);
}

export function emitMediaDownloadFinished(event: MediaDownloadFinishedEvent): void {
  for (const listener of mediaDownloadFinishedListeners) listener(event);
}

export interface ObjectUrlMockState {
  createObjectUrl: typeof URL.createObjectURL | undefined;
  revokeObjectUrl: typeof URL.revokeObjectURL | undefined;
}

export function installObjectUrlMock(objectUrl: string): ObjectUrlMockState {
  const state = {
    createObjectUrl: URL.createObjectURL,
    revokeObjectUrl: URL.revokeObjectURL,
  };
  URL.createObjectURL = vi.fn(() => objectUrl);
  URL.revokeObjectURL = vi.fn();
  return state;
}

export function restoreObjectUrlMock(state: ObjectUrlMockState): void {
  if (state.createObjectUrl) URL.createObjectURL = state.createObjectUrl;
  if (state.revokeObjectUrl) URL.revokeObjectURL = state.revokeObjectUrl;
}

export interface MediaElementMockState {
  canPlayType: typeof HTMLMediaElement.prototype.canPlayType;
  pause: typeof HTMLMediaElement.prototype.pause;
  play: typeof HTMLMediaElement.prototype.play;
}

export function installMediaElementMocks(): MediaElementMockState {
  const state = {
    canPlayType: HTMLMediaElement.prototype.canPlayType,
    pause: HTMLMediaElement.prototype.pause,
    play: HTMLMediaElement.prototype.play,
  };
  HTMLMediaElement.prototype.canPlayType = vi.fn((mimeType: string) => (
    mimeType === "audio/mpeg" ? "probably" : ""
  ));
  HTMLMediaElement.prototype.pause = vi.fn(function pause(this: HTMLMediaElement) {
    this.dispatchEvent(new Event("pause"));
  });
  HTMLMediaElement.prototype.play = vi.fn(function play(this: HTMLMediaElement) {
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  return state;
}

export function restoreMediaElementMocks(state: MediaElementMockState): void {
  HTMLMediaElement.prototype.canPlayType = state.canPlayType;
  HTMLMediaElement.prototype.pause = state.pause;
  HTMLMediaElement.prototype.play = state.play;
}

export interface ImageMessageTestEnvironment extends MediaRendererTestRoot {
  mediaElementMocks: MediaElementMockState;
  objectUrlMock: ObjectUrlMockState;
  originalImage: typeof Image | undefined;
  resizeObserverMock: ResizeObserverMockState;
}

export function setupImageMessageTestEnvironment(): ImageMessageTestEnvironment {
  const testRoot = createMediaRendererTestRoot();
  const originalImage = window.Image;
  resetMediaRendererMocks();
  mockFetchMediaSource.mockResolvedValue({
    data: window.btoa("image bytes"),
    mimeType: "image/png",
  });
  installMediaRendererElectronApi();
  return {
    ...testRoot,
    mediaElementMocks: installMediaElementMocks(),
    objectUrlMock: installObjectUrlMock("blob:encrypted-image"),
    originalImage,
    resizeObserverMock: installResizeObserverMock(),
  };
}

export async function cleanupImageMessageTestEnvironment(environment: ImageMessageTestEnvironment): Promise<void> {
  await cleanupMediaRendererTestRoot(environment);
  restoreResizeObserverMock(environment.resizeObserverMock);
  restoreObjectUrlMock(environment.objectUrlMock);
  restoreMediaElementMocks(environment.mediaElementMocks);
  if (environment.originalImage) window.Image = environment.originalImage;
  cleanupMediaRendererElectronApi();
}

export async function flushPromises(count = 4): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

export function expectAccountMediaUrl(actual: string | null | undefined, source: string) {
  const parsed = new URL(actual ?? "");
  expect(["tungstn-media-cache:", "tungstn-media-playback:"]).toContain(parsed.protocol);
  expect(parsed.searchParams.get("clientId")).toBe("client-1");
  expect(parsed.searchParams.get("source")).toBe(source);
}
