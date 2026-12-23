import { cloneElement, createElement, isValidElement, type ButtonHTMLAttributes } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect, vi } from "vitest";

export const mockFetchMedia = vi.fn();
export const mockFetchMediaSource = vi.fn();
export const mockRegisterEncryptedThumbnailSource = vi.fn();
export const mockRegisterMediaDownloadIntent = vi.fn();
export const mockGetMediaDownloadStatus = vi.fn();
export const mockOpenMediaDownload = vi.fn();
export const mockReadMediaDownload = vi.fn();
export const mockShowMediaDownload = vi.fn();
export const mockWriteClipboardImage = vi.fn();
export const mediaDownloadFinishedListeners = new Set<(event: {
  filename: string;
  mediaKey: string;
  state: "completed" | "cancelled" | "interrupted";
}) => void>();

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
  mockRegisterMediaDownloadIntent.mockReset();
  mockRegisterMediaDownloadIntent.mockResolvedValue(undefined);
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
  mockShowMediaDownload.mockReset();
  mockShowMediaDownload.mockResolvedValue({ ok: true });
  mockWriteClipboardImage.mockReset();
  mockWriteClipboardImage.mockResolvedValue(undefined);
  mediaDownloadFinishedListeners.clear();
}

export function installMediaRendererElectronApi(): void {
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: {
      getMediaDownloadStatus: mockGetMediaDownloadStatus,
      onMediaDownloadFinished: vi.fn((callback) => {
        mediaDownloadFinishedListeners.add(callback);
        return () => mediaDownloadFinishedListeners.delete(callback);
      }),
      openExternal: vi.fn(),
      openMediaDownload: mockOpenMediaDownload,
      readMediaDownload: mockReadMediaDownload,
      registerEncryptedThumbnailSource: mockRegisterEncryptedThumbnailSource,
      registerMediaDownloadIntent: mockRegisterMediaDownloadIntent,
      showMediaDownload: mockShowMediaDownload,
      writeClipboardImage: mockWriteClipboardImage,
    },
  });
}

export function cleanupMediaRendererElectronApi(): void {
  document.querySelectorAll("[data-file-download-iframe='true']").forEach((element) => element.remove());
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

export function emitMediaDownloadFinished(event: {
  filename: string;
  mediaKey: string;
  state: "completed" | "cancelled" | "interrupted";
}): void {
  for (const listener of mediaDownloadFinishedListeners) listener(event);
}

export async function loadDownloadIframeAndReadPostMessage(): Promise<{
  data: Record<string, unknown>;
}> {
  const iframe = await vi.waitFor(() => {
    const element = document.querySelector<HTMLIFrameElement>("[data-file-download-iframe='true']");
    expect(element).not.toBeNull();
    return element!;
  });
  let contentWindow = iframe.contentWindow;
  if (!contentWindow) {
    // happy-dom 21 disables iframe page loading by default, leaving contentWindow null.
    const stubWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: stubWindow,
    });
    contentWindow = stubWindow;
  }
  const postMessage = vi.spyOn(contentWindow, "postMessage");

  await act(async () => {
    iframe?.dispatchEvent(new Event("load"));
    await Promise.resolve();
  });

  await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
  const call = postMessage.mock.calls[0];
  expect(call).toBeDefined();
  if (!call) throw new Error("Download iframe postMessage call was not captured");
  expect(call[1]).toBe("*");
  const port = ((call as unknown[])[2] as Transferable[] | undefined)?.[0] as MessagePort;
  expect(port).toBeDefined();
  const click = new Promise<void>((resolve) => {
    port.onmessage = ({ data }) => { expect(data).toBe("download"); port.close(); resolve(); };
  });
  port.postMessage("blob:null/aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa");
  await click;
  const data = call[0];
  expect(data).toEqual(expect.objectContaining({
    blob: expect.any(Blob),
    token: expect.any(String),
  }));
  if (typeof data !== "object" || data === null) {
    throw new Error("Download iframe postMessage payload was invalid");
  }
  const token = (data as { token?: unknown }).token;
  expect(new URL(iframe!.src).hash).not.toBe("");
  expect(decodeURIComponent(new URL(iframe!.src).hash.slice(1))).toBe(token);
  return { data: data as Record<string, unknown> };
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
