// @vitest-environment happy-dom
import { act, createElement } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupImageMessageTestEnvironment,
  emitMediaDownloadFinished,
  emitMediaDownloadProgress,
  flushPromises,
  mockCancelMediaDownload,
  mockCopyMediaDownloadFile,
  mockCopyMediaDownloadImage,
  mockDiscardResumableMediaDownload,
  mockFetchMedia,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockListResumableMediaDownloads,
  mockOpenMediaDownload,
  mockReadMediaDownload,
  mockRegisterEncryptedThumbnailSource,
  mockShowMediaDownload,
  mockStartMediaDownload,
  mockStartMediaDownloadDrag,
  mockWriteClipboardImage,
  requireRenderedImage,
  selectContextMenuItem,
  setupImageMessageTestEnvironment,
  type ImageMessageTestEnvironment,
} from "./media-message-test-harness";
import {
  buildStickerDownloadFilename,
  StickerMessage,
} from "./media/sticker-message";
import { createMediaDownloadKey, mediaDownloadIdentity } from "./media/media-download-service";

async function openRenderedStickerContextMenu(container: HTMLElement): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLElement>("[data-timeline-sticker='true']");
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

describe("buildStickerDownloadFilename", () => {
  it("builds sensible filenames from body and mimeType with clean fallbacks", () => {
    expect(buildStickerDownloadFilename("wave sticker", "image/webp")).toBe("wave sticker.webp");
    expect(buildStickerDownloadFilename("wave sticker", "image/webp; charset=utf-8")).toBe("wave sticker.webp");
    expect(buildStickerDownloadFilename("wave sticker", null)).toBe("wave sticker");
    expect(buildStickerDownloadFilename("", null)).toBe("sticker");
    expect(buildStickerDownloadFilename("   ", "image/png")).toBe("sticker.png");
    expect(buildStickerDownloadFilename("...", "image/webp")).toBe("sticker.webp");
    expect(buildStickerDownloadFilename("attachment", "image/png")).toBe("attachment.png");
    expect(buildStickerDownloadFilename("happy.png", "image/webp")).toBe("happy.png");
    expect(buildStickerDownloadFilename("pack v1.2", "image/webp")).toBe("pack v1.2.webp");
    expect(buildStickerDownloadFilename("CON", "image/png")).toBe("_CON.png");
    expect(buildStickerDownloadFilename("cat/dog:wave", "image/gif")).toBe("cat_dog_wave.gif");
  });
});

describe("StickerMessage E2EE, downloads, clipboard copy, and context menu", () => {
  let environment: ImageMessageTestEnvironment;
  let container: HTMLDivElement;
  let root: ImageMessageTestEnvironment["root"];

  beforeEach(() => {
    environment = setupImageMessageTestEnvironment();
    container = environment.container;
    root = environment.root;
  });

  afterEach(async () => {
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await cleanupImageMessageTestEnvironment(environment);
  });

  it("uses explicit mxc thumbnailUrl for plain sticker preview while downloading and copying the full url", async () => {
    const fullBytes = "plain-full-sticker-bytes";
    mockFetchMedia.mockResolvedValue({
      data: window.btoa(fullBytes),
      mimeType: "image/webp",
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "wave sticker",
          url: "mxc://example/full-sticker",
          thumbnailUrl: "mxc://example/thumb-sticker",
          thumbnailMimeType: "image/png",
          mimeType: "image/webp",
          width: 512,
          height: 512,
          size: 2048,
          isAnimated: true,
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });
    await flushPromises();

    const { src } = requireRenderedImage(container);
    const parsed = new URL(src);
    expect(parsed.protocol).toBe("tungstn-media-cache:");
    expect(parsed.searchParams.get("source")).toBe("mxc://example/thumb-sticker");
    expect(parsed.searchParams.get("originalSource")).toBe("mxc://example/full-sticker");
    expect(parsed.searchParams.get("mimeType")).toBe("image/png");
    expect(container.querySelector("[data-sticker-download-progress='true']")).toBeNull();
    expect(container.querySelector("[data-media-download-error='true']")).toBeNull();

    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();

    expect(mockFetchMedia).toHaveBeenCalledExactlyOnceWith("client-1", "mxc://example/full-sticker");
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(fullBytes);
  });

  it("treats known static PNG stickers as non-animated and falls back to body text when all sources fail", async () => {
    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "static cat",
          url: "mxc://example/static-cat",
          mimeType: "image/png",
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });

    const sticker = container.querySelector<HTMLElement>("[data-timeline-sticker='true']");
    const initialSrc = requireRenderedImage(container).src;
    expect(initialSrc.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);

    // Static PNG does not switch source on hover.
    await act(async () => {
      sticker?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(requireRenderedImage(container).src).toBe(initialSrc);

    // Thumbnail decode error falls back to full playback source.
    await act(async () => {
      container.querySelector("img")?.dispatchEvent(new Event("error"));
    });
    const fallbackSrc = requireRenderedImage(container).src;
    expect(fallbackSrc.startsWith("tungstn-media-playback://media?")).toBe(true);

    // Full source decode error falls back gracefully to body text.
    await act(async () => {
      container.querySelector("img")?.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("static cat");
  });

  it("renders a placeholder for send-queue local echo stickers and a FileMessage for encrypted stickers when previewMedia is false", async () => {
    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "uploading sticker",
          url: "mxc://send-queue.localhost/local-sticker",
          mimeType: "image/webp",
          previewMedia: true,
        }),
      );
    });
    expect(container.querySelector("[data-timeline-media-placeholder='true']")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();

    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-hidden" } });
    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "secret sticker",
          url: "mxc://example/encrypted-hidden",
          sourceJson,
          mimeType: "image/webp",
          size: 4096,
          previewMedia: false,
        }),
      );
    });
    await flushPromises();

    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("secret sticker.webp");
    expect(container.textContent).toContain("4.0 KB");
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
  });

  it("renders encrypted stickers via cached encrypted thumbnails using thumbnailSourceJson and copies the full original sourceJson", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-full" } });
    const thumbnailSourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-thumb" } });
    const decryptedFullBytes = "decrypted-full-sticker-bytes";
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa(decryptedFullBytes),
      mimeType: "image/png",
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "secret png",
          url: "mxc://example/encrypted-full",
          sourceJson,
          thumbnailUrl: "mxc://example/encrypted-thumb",
          thumbnailSourceJson,
          thumbnailMimeType: "image/png",
          mimeType: "image/png",
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      const rendered = requireRenderedImage(container);
      expect(rendered.src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
    });
    expect(mockRegisterEncryptedThumbnailSource).toHaveBeenCalledWith({
      clientId: "client-1",
      sourceJson: thumbnailSourceJson,
    });
    expect(mockFetchMediaSource).not.toHaveBeenCalled();

    const parsed = new URL(requireRenderedImage(container).src);
    expect(parsed.searchParams.get("encryptedSourceToken")).toBe("a".repeat(64));
    expect(parsed.searchParams.get("source")).toBeNull();

    // Context menu Copy fetches the full sourceJson (never thumbnailSourceJson).
    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();

    expect(mockFetchMediaSource).toHaveBeenCalledExactlyOnceWith("client-1", sourceJson);
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(decryptedFullBytes);
  });

  it("renders encrypted stickers via useEncryptedMediaObjectUrl when thumbnail registration fails and reuses the loaded Blob on Copy", async () => {
    mockRegisterEncryptedThumbnailSource.mockRejectedValueOnce(new Error("thumbnail cache unavailable"));
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-inline" } });
    const decryptedBytes = "already-loaded-encrypted-sticker-bytes";
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa(decryptedBytes),
      mimeType: "image/png",
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "encrypted cat",
          url: "",
          sourceJson,
          mimeType: "image/png",
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"))
        .toBe("blob:encrypted-image");
    });
    expect(mockFetchMediaSource).toHaveBeenCalledExactlyOnceWith("client-1", sourceJson);

    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();

    // Reuses the already-loaded Blob directly without a second fetch_media_source IPC.
    expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(decryptedBytes);
  });

  it("decrypts animated encrypted stickers on hover once, pauses back to cached thumbnail on mouseout, and reuses the Blob on Copy", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-animated" } });
    const animatedBytes = "encrypted-animated-webp-bytes";
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa(animatedBytes),
      mimeType: "image/webp",
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "dance",
          url: "mxc://example/encrypted-animated",
          sourceJson,
          mimeType: "image/webp",
          isAnimated: true,
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
    });
    expect(mockFetchMediaSource).not.toHaveBeenCalled();

    const sticker = container.querySelector<HTMLElement>("[data-timeline-sticker='true']");
    await act(async () => {
      sticker?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(requireRenderedImage(container).src).toBe("blob:encrypted-image");
    });
    expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);

    await act(async () => {
      sticker?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expect(requireRenderedImage(container).src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);

    // Re-hovering uses the already-decrypted object URL with zero extra fetchMediaSource calls.
    await act(async () => {
      sticker?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(requireRenderedImage(container).src).toBe("blob:encrypted-image");
    expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);

    // Context menu Copy reuses the warm Blob without re-fetching.
    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();

    expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(animatedBytes);
  });

  it("falls back to body text when encrypted sticker decryption fails", async () => {
    mockRegisterEncryptedThumbnailSource.mockRejectedValueOnce(new Error("no thumbnail"));
    mockFetchMediaSource.mockRejectedValueOnce(new Error("decryption failed"));
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/broken-encrypted" } });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "unreadable sticker",
          url: "",
          sourceJson,
          mimeType: "image/png",
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).toBe("unreadable sticker");
    });
  });

  it("supports Download, Cancel, Save as, rate-limited Retry countdown, progress/error notices, localUrl switch, Open, Show in folder, and downloaded Copy", async () => {
    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "wave sticker",
          url: "mxc://example/downloadable-sticker",
          mimeType: "image/webp",
          size: 1024,
          previewMedia: true,
          autoplayGifs: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => requireRenderedImage(container));
    expect(container.querySelector("[data-sticker-download-progress='true']")).toBeNull();
    expect(container.querySelector("[data-media-download-error='true']")).toBeNull();

    // Context menu Download starts a download with the derived .webp filename.
    await openRenderedStickerContextMenu(container);
    const downloadItem = document.querySelector<HTMLElement>("[data-sticker-download-action='true']");
    expect(downloadItem).not.toBeNull();
    await vi.waitFor(() => expect(downloadItem?.hasAttribute("data-disabled")).toBe(false));
    await selectContextMenuItem("[data-sticker-download-action='true']");
    await flushPromises();

    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      filename: "wave sticker.webp",
      mediaKey: expect.stringMatching(/^client-1~sha256:[a-f0-9]{64}$/),
      url: "mxc://example/downloadable-sticker",
    }));
    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };

    // Progress renders compact progress bar below sticker and switches context menu to Cancel.
    await act(async () => {
      emitMediaDownloadProgress({
        bytesReceived: 512,
        downloadId: "11111111-1111-4111-8111-111111111111",
        mediaKey: req.mediaKey,
        phase: "downloading",
        totalBytes: 1024,
      });
      await Promise.resolve();
    });
    const progress = container.querySelector<HTMLElement>("[data-sticker-download-progress='true']");
    expect(progress).not.toBeNull();
    expect(progress?.textContent).toContain("50%");

    await openRenderedStickerContextMenu(container);
    expect(document.querySelector("[data-sticker-context-save-as-action='true']")).toBeNull();
    expect(document.querySelector("[data-sticker-context-cancel-action='true']")).not.toBeNull();
    await selectContextMenuItem("[data-sticker-context-cancel-action='true']");
    expect(mockCancelMediaDownload).toHaveBeenCalledWith({
      clientId: "client-1",
      downloadId: "11111111-1111-4111-8111-111111111111",
    });

    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "wave sticker.webp",
        mediaKey: req.mediaKey,
        state: "cancelled",
      });
      await Promise.resolve();
    });
    expect(container.querySelector("[data-sticker-download-progress='true']")).toBeNull();

    // Context menu Save as starts a saveAs download.
    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-save-as-action='true']");
    await flushPromises();
    expect(mockStartMediaDownload).toHaveBeenLastCalledWith(expect.objectContaining({
      filename: "wave sticker.webp",
      saveAs: true,
      url: "mxc://example/downloadable-sticker",
    }));

    // Rate-limited failure shows error notice and disables primary Retry + Save as during countdown.
    await act(async () => {
      emitMediaDownloadFinished({
        code: "rate_limited",
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "wave sticker.webp",
        mediaKey: req.mediaKey,
        retryAfterMs: 5000,
        state: "failed",
      });
      await Promise.resolve();
    });
    expect(container.querySelector("[data-media-download-error='true']")?.textContent).toContain("Too many requests.");

    await openRenderedStickerContextMenu(container);
    const rateLimitedRetry = document.querySelector<HTMLElement>("[data-sticker-download-action='true']");
    const rateLimitedSaveAs = document.querySelector<HTMLElement>("[data-sticker-context-save-as-action='true']");
    expect(rateLimitedRetry?.textContent).toMatch(/Retry \(\d+s\)/);
    expect(rateLimitedRetry?.hasAttribute("data-disabled")).toBe(true);
    expect(rateLimitedSaveAs?.hasAttribute("data-disabled")).toBe(true);

    // Non-rate-limited failure enables Retry in context menu.
    await act(async () => {
      emitMediaDownloadFinished({
        code: "network",
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "wave sticker.webp",
        mediaKey: req.mediaKey,
        state: "failed",
      });
      await Promise.resolve();
    });
    await selectContextMenuItem("[data-sticker-download-action='true']");
    await flushPromises();
    expect(mockStartMediaDownload).toHaveBeenCalledTimes(3);

    // Completion hides progress & error, switches img src to localUrl, and enables Open + Show in folder + fast local Copy.
    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "wave sticker.webp",
        localUrl: "tungstn-media-download://local/wave-sticker",
        mediaKey: req.mediaKey,
        size: 1024,
        state: "completed",
      });
      await Promise.resolve();
    });

    expect(container.querySelector("[data-sticker-download-progress='true']")).toBeNull();
    expect(container.querySelector("[data-media-download-error='true']")).toBeNull();
    expect(requireRenderedImage(container).src).toBe("tungstn-media-download://local/wave-sticker");

    await openRenderedStickerContextMenu(container);
    expect(document.querySelector("[data-sticker-download-action='true']")?.textContent).toContain("Open");
    expect(document.querySelector("[data-sticker-show-in-folder='true']")).not.toBeNull();
    await selectContextMenuItem("[data-sticker-download-action='true']");
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(req.mediaKey);

    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-show-in-folder='true']");
    expect(mockShowMediaDownload).toHaveBeenCalledWith(req.mediaKey);

    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();
    expect(mockCopyMediaDownloadImage).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey: req.mediaKey,
    });
    expect(mockReadMediaDownload).not.toHaveBeenCalled();
    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockWriteClipboardImage).not.toHaveBeenCalled();
  });

  it("omits the secondary Show in folder item when a downloaded sticker filename has no openable extension", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "wave sticker",
      localUrl: "tungstn-media-download://local/wave-no-ext",
      size: 512,
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "wave sticker",
          url: "mxc://example/no-ext-sticker",
          previewMedia: true,
          autoplayGifs: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src).toBe("tungstn-media-download://local/wave-no-ext");
    });

    await openRenderedStickerContextMenu(container);
    expect(document.querySelector("[data-sticker-download-action='true']")?.textContent)
      .toContain("Show in folder");
    expect(document.querySelector("[data-sticker-show-in-folder='true']")).toBeNull();
  });

  it("uses localUrl for already-downloaded encrypted stickers without fetching encrypted media and falls back if localUrl fails to decode", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-downloaded" } });
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "secret.png",
      localUrl: "tungstn-media-download://local/secret-sticker",
      size: 2048,
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "secret",
          url: "mxc://example/encrypted-downloaded",
          sourceJson,
          mimeType: "image/png",
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src).toBe("tungstn-media-download://local/secret-sticker");
    });
    expect(mockRegisterEncryptedThumbnailSource).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();

    // Copying uses the downloaded fast path directly.
    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();
    expect(mockCopyMediaDownloadImage).toHaveBeenCalledOnce();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();

    // If the local downloaded file fails to decode, falls back cleanly to the encrypted source.
    await act(async () => {
      container.querySelector("img")?.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
    });
    expect(mockRegisterEncryptedThumbnailSource).toHaveBeenCalledWith({
      clientId: "client-1",
      sourceJson,
    });
  });

  it("falls back to useEncryptedMediaObjectUrl when a cached encrypted thumbnail fails to decode", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-thumb-fail" } });
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa("fallback-decrypted-bytes"),
      mimeType: "image/png",
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "thumb fallback",
          url: "",
          sourceJson,
          mimeType: "image/png",
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });
    await flushPromises();

    const { image } = await vi.waitFor(() => {
      const rendered = requireRenderedImage(container);
      expect(rendered.src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
      return rendered;
    });
    expect(mockFetchMediaSource).not.toHaveBeenCalled();

    await act(async () => {
      image.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src).toBe("blob:encrypted-image");
    });
    expect(mockFetchMediaSource).toHaveBeenCalledExactlyOnceWith("client-1", sourceJson);
  });

  it("plays animated encrypted stickers via useEncryptedMediaObjectUrl when autoplayGifs is true and downloads with sourceJson", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-autoplay" } });
    const animatedBytes = "autoplay-encrypted-gif-bytes";
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa(animatedBytes),
      mimeType: "image/gif",
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "party parrot",
          url: "mxc://example/encrypted-autoplay",
          sourceJson,
          mimeType: "image/gif",
          isAnimated: true,
          size: 4096,
          previewMedia: true,
          autoplayGifs: true,
        }),
      );
    });

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(requireRenderedImage(container).src).toBe("blob:encrypted-image");
    });
    expect(mockRegisterEncryptedThumbnailSource).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).toHaveBeenCalledExactlyOnceWith("client-1", sourceJson);

    // Copy reuses the loaded Blob directly with zero extra fetchMediaSource calls.
    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();
    expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(animatedBytes);

    // Download passes sourceJson (not plain url) and switches img to localUrl on completion.
    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-download-action='true']");
    await flushPromises();

    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      filename: "party parrot.gif",
      sourceJson,
      url: undefined,
    }));
    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "party parrot.gif",
        localUrl: "tungstn-media-download://local/party-parrot",
        mediaKey: req.mediaKey,
        size: 4096,
        state: "completed",
      });
      await Promise.resolve();
    });

    expect(requireRenderedImage(container).src).toBe("tungstn-media-download://local/party-parrot");
  });

  it("shows the static-frame notice when copying an animated sticker and enables drag-out only when downloaded", async () => {
    const toastInfoSpy = vi.spyOn(toast, "info").mockImplementation(() => "");
    mockFetchMedia.mockResolvedValue({
      data: window.btoa("animated-sticker-bytes"),
      mimeType: "image/webp",
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "wave sticker",
          url: "mxc://example/drag-anim-sticker",
          mimeType: "image/webp",
          isAnimated: true,
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });
    await flushPromises();

    // Non-downloaded sticker is not draggable.
    const nonDownloadedSticker = container.querySelector<HTMLElement>("[data-timeline-sticker='true']");
    expect(nonDownloadedSticker).not.toBeNull();
    expect(nonDownloadedSticker?.getAttribute("draggable")).toBeNull();
    const nonDownloadedDrag = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => {
      nonDownloadedSticker?.dispatchEvent(nonDownloadedDrag);
    });
    expect(nonDownloadedDrag.defaultPrevented).toBe(false);
    expect(mockStartMediaDownloadDrag).not.toHaveBeenCalled();

    // Copying animated sticker triggers toast.info only when animatedFrameOnly is true.
    mockWriteClipboardImage.mockResolvedValueOnce({ animatedFrameOnly: true });
    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();
    expect(toastInfoSpy).toHaveBeenCalledExactlyOnceWith("Copied first frame as a static image.");

    toastInfoSpy.mockClear();
    mockWriteClipboardImage.mockResolvedValueOnce({ animatedFrameOnly: false });
    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();
    expect(toastInfoSpy).not.toHaveBeenCalled();

    // Downloaded sticker is draggable and triggers startMediaDownloadDrag.
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "wave sticker.webp",
      localUrl: "tungstn-media-download://local/wave-drag",
      size: 2048,
    });
    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "wave sticker",
          url: "mxc://example/drag-downloaded-sticker",
          mimeType: "image/webp",
          isAnimated: true,
          previewMedia: true,
          autoplayGifs: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src).toBe("tungstn-media-download://local/wave-drag");
    });

    const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
    const downloadedSticker = container.querySelector<HTMLElement>("[data-timeline-sticker='true']");
    expect(downloadedSticker?.getAttribute("draggable")).toBe("true");
    expect(downloadedSticker?.getAttribute("data-media-download-draggable")).toBe("true");

    const dragEvent = new Event("dragstart", { bubbles: true, cancelable: true });
    await act(async () => {
      downloadedSticker?.dispatchEvent(dragEvent);
    });
    expect(dragEvent.defaultPrevented).toBe(true);
    expect(mockStartMediaDownloadDrag).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey,
    });
  });

  it("supports Resume and Discard partial download in the sticker context menu", async () => {
    const url = "mxc://example/resumable-sticker";
    const resolvedKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url }));
    mockListResumableMediaDownloads.mockResolvedValue([
      {
        bytesReceived: 512,
        filename: "wave sticker.webp",
        mediaKey: resolvedKey,
        totalBytes: 2048,
        updatedAtMs: Date.now(),
      },
    ]);

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "wave sticker",
          url,
          mimeType: "image/webp",
          size: 2048,
          previewMedia: true,
          autoplayGifs: true,
        }),
      );
    });
    await flushPromises();
    await vi.waitFor(() => requireRenderedImage(container));

    // Context menu shows Resume + Discard partial download for hydrated partial.
    await openRenderedStickerContextMenu(container);
    const resumeItem = document.querySelector<HTMLElement>("[data-sticker-download-action='true']");
    const discardItem = document.querySelector<HTMLElement>("[data-sticker-context-discard-action='true']");
    expect(resumeItem?.textContent).toContain("Resume");
    expect(discardItem?.textContent).toContain("Discard partial download");

    await selectContextMenuItem("[data-sticker-download-action='true']");
    await flushPromises();
    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      discardPartial: false,
      forceRedownload: false,
      mediaKey: resolvedKey,
    }));

    // Live recoverable failure keeps Resume + Discard available in context menu and error notice.
    await act(async () => {
      emitMediaDownloadFinished({
        bytesReceived: 1024,
        code: "network",
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "wave sticker.webp",
        mediaKey: resolvedKey,
        resumable: true,
        state: "failed",
        totalBytes: 2048,
      });
      await Promise.resolve();
    });

    expect(container.querySelector("[data-media-download-resume='true']")).not.toBeNull();
    expect(container.querySelector("[data-media-download-discard='true']")).not.toBeNull();

    await openRenderedStickerContextMenu(container);
    await selectContextMenuItem("[data-sticker-context-discard-action='true']");
    await flushPromises();

    expect(mockDiscardResumableMediaDownload).toHaveBeenCalledWith({
      clientId: "client-1",
      mediaKey: resolvedKey,
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-media-download-error='true']")).toBeNull();
    });

    await openRenderedStickerContextMenu(container);
    expect(document.querySelector("[data-sticker-context-discard-action='true']")).toBeNull();
    expect(document.querySelector("[data-sticker-download-action='true']")?.textContent).toContain("Download");
  });

  it("exposes Copy file in the sticker context menu only when downloaded", async () => {
    const url = "mxc://example/context-copy-file-sticker";
    const resolvedKey = await createMediaDownloadKey("client-1", mediaDownloadIdentity({ url }));

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "wave sticker",
          url,
          mimeType: "image/webp",
          size: 2048,
          previewMedia: true,
          autoplayGifs: true,
        }),
      );
    });
    await flushPromises();
    await vi.waitFor(() => requireRenderedImage(container));

    await openRenderedStickerContextMenu(container);
    expect(document.querySelector("[data-sticker-context-copy-file-action='true']")).toBeNull();

    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "55555555-5555-4555-8555-555555555555",
        filename: "wave sticker.webp",
        localUrl: "tungstn-media-download://local/sticker-copy-file",
        mediaKey: resolvedKey,
        size: 2048,
        state: "completed",
      });
      await Promise.resolve();
    });
    await flushPromises();

    await openRenderedStickerContextMenu(container);
    const copyFileItem = document.querySelector<HTMLElement>("[data-sticker-context-copy-file-action='true']");
    expect(copyFileItem?.textContent).toContain("Copy file");
    await selectContextMenuItem("[data-sticker-context-copy-file-action='true']");
    await flushPromises();

    expect(mockCopyMediaDownloadFile).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey: resolvedKey,
    });
  });

  it("invalidates downloaded status when sticker image copy reports [missing] before falling back", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "wave sticker.webp",
      localUrl: "tungstn-media-download://local/missing-sticker",
      size: 2048,
    });
    mockCopyMediaDownloadImage.mockRejectedValueOnce(
      new Error("Error invoking remote method 'media-download-copy-image': Error: [missing] Media download not found"),
    );
    mockFetchMedia.mockResolvedValue({
      data: window.btoa("fallback-sticker-bytes"),
      mimeType: "image/webp",
    });

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "wave sticker",
          url: "mxc://example/missing-sticker",
          mimeType: "image/webp",
          previewMedia: true,
          autoplayGifs: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src).toBe("tungstn-media-download://local/missing-sticker");
    });

    await openRenderedStickerContextMenu(container);
    expect(document.querySelector("[data-sticker-context-copy-file-action='true']")).not.toBeNull();
    await selectContextMenuItem("[data-sticker-context-copy-action='true']");
    await flushPromises();

    expect(mockCopyMediaDownloadImage).toHaveBeenCalledOnce();
    expect(mockFetchMedia).toHaveBeenCalledExactlyOnceWith("client-1", "mxc://example/missing-sticker");
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe("fallback-sticker-bytes");

    await openRenderedStickerContextMenu(container);
    expect(document.querySelector("[data-sticker-context-copy-file-action='true']")).toBeNull();
    expect(document.querySelector("[data-sticker-download-action='true']")?.textContent).toContain("Download");
  });
});
