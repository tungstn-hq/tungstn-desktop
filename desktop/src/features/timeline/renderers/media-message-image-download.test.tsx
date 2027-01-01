// @vitest-environment happy-dom
import { expectAccountMediaUrl } from "./media-message-test-harness";
import { createElement } from "react";
import { act } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClipboardImageError,
  isClipboardImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
} from "@/core/platform/clipboard-image-error";
import {
  cleanupImageMessageTestEnvironment,
  emitMediaDownloadFinished,
  flushPromises,
  mockCopyMediaDownloadImage,
  mockFetchMedia,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockOpenMediaDownload,
  mockReadMediaDownload,
  mockRegisterEncryptedThumbnailSource,
  mockShowMediaDownload,
  mockStartMediaDownload,
  mockWriteClipboardImage,
  openRenderedImageContextMenu,
  requireRenderedImage,
  selectContextMenuItem,
  setupImageMessageTestEnvironment,
  type ImageMessageTestEnvironment,
} from "./media-message-test-harness";
import { ImageMessage } from "./media/image-message";
import {
  fetchPlayableMediaBytes,
  maxBase64LengthForBytes,
  MediaDownloadReadError,
} from "./media/media-download-service";
import { decodeDataImageUrl } from "./media/use-image-clipboard-copy";

describe("ImageMessage downloads and previews", () => {
  let environment: ImageMessageTestEnvironment;
  let container: HTMLDivElement;
  let root: ImageMessageTestEnvironment["root"];

  beforeEach(() => {
    environment = setupImageMessageTestEnvironment();
    container = environment.container;
    root = environment.root;
  });

  afterEach(async () => {
    await cleanupImageMessageTestEnvironment(environment);
  });

  it("lets unknown image preview frames shrink-wrap intrinsic image width", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "narrow.gif",
          autoplayGifs: false,
          url: "mxc://example/narrow-gif",
          width: null,
          height: null,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const { image } = await vi.waitFor(() => requireRenderedImage(container));
    const frame = image.parentElement?.parentElement as HTMLElement | null;
    expect(frame?.style.height).toBe("225px");
    expect(frame?.style.maxWidth).toBe("min(100%, 400px)");
    expect(frame?.style.width).toBe("");
    expect(frame?.style.aspectRatio).toBe("");
    expect(image.style.height).toBe("100%");
    expect(image.style.maxWidth).toBe("100%");
    expect(image.style.width).toBe("auto");

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-image-collapse-action='true']")?.click();
    });
    expect(container.querySelector("img")).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-image-expand-action='true']")?.click();
    });

    const expandedImage = await vi.waitFor(() => requireRenderedImage(container).image);
    const expandedFrame = expandedImage.parentElement?.parentElement as HTMLElement | null;
    expect(expandedFrame?.style.height).toBe("225px");
    expect(expandedFrame?.style.maxWidth).toBe("min(100%, 400px)");
    expect(expandedFrame?.style.width).toBe("");
    expect(expandedFrame?.style.aspectRatio).toBe("");
    expect(expandedImage.style.width).toBe("auto");
  });

  it("downloads image messages through the shared media download flow", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          url: "mxc://example/plain-image",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    // Download-key hashing and status lookup can outlive a fixed microtask flush.
    await vi.waitFor(() => requireRenderedImage(container));
    await openRenderedImageContextMenu(container);
    const download = document.querySelector<HTMLElement>("[data-image-download-action='true']");
    expect(download).not.toBeNull();
    expect(document.querySelector("[data-image-open-external-action='true']")).not.toBeNull();
    await vi.waitFor(() => expect(download?.hasAttribute("data-disabled")).toBe(false));

    await selectContextMenuItem("[data-image-download-action='true']");
    await flushPromises();

    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      filename: "photo.png",
      mediaKey: expect.stringMatching(/^client-1~sha256:[a-f0-9]{64}$/),
      url: "mxc://example/plain-image",
    }));

    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "photo.png",
        localUrl: "tungstn-media-download://local/photo",
        mediaKey: req.mediaKey,
        size: 1234,
        state: "completed",
      });
      await Promise.resolve();
    });
  });

  it("falls back to the file renderer when the full image source cannot decode", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          url: "mxc://example/photo",
          mimeType: "image/png",
          width: 320,
          height: 240,
          size: 1024,
          previewMedia: true,
        }),
      );
    });

    const { image } = await vi.waitFor(() => {
      const rendered = requireRenderedImage(container);
      expectAccountMediaUrl(rendered.src, "mxc://example/photo");
      return rendered;
    });
    expect(container.querySelector(".lucide-paperclip")).toBeNull();

    await act(async () => {
      image.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector(".lucide-paperclip")).not.toBeNull();
      expect(container.textContent).toContain("photo.png");
      expect(container.textContent).toContain("1.0 KB");
      expect(container.textContent).toContain("Download");
    });
    expect(container.querySelector<HTMLAnchorElement>('a[download="photo.png"]')).toBeNull();
  });

  it("shows a placeholder for send-queue local echo image URLs", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "queued.png",
          autoplayGifs: false,
          url: "mxc://send-queue.localhost/local-image",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    expect(container.querySelector("[data-timeline-media-placeholder='true']")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders the thumbnail inline while keeping actions on the full image URL", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          url: "mxc://example/full-image",
          thumbnailUrl: "mxc://example/thumb-image",
          thumbnailMimeType: "image/jpeg",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expectAccountMediaUrl(requireRenderedImage(container).src, "mxc://example/thumb-image");
    });
    await openRenderedImageContextMenu(container);
    const download = document.querySelector<HTMLElement>("[data-image-download-action='true']");
    expect(download).not.toBeNull();
    await vi.waitFor(() => expect(download?.hasAttribute("data-disabled")).toBe(false));

    await selectContextMenuItem("[data-image-download-action='true']");
    await flushPromises();

    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      filename: "photo.png",
      mediaKey: expect.stringMatching(/^client-1~sha256:[a-f0-9]{64}$/),
      url: "mxc://example/full-image",
    }));
    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };
    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "photo.png",
        localUrl: "tungstn-media-download://local/photo",
        mediaKey: req.mediaKey,
        size: 1234,
        state: "completed",
      });
      await Promise.resolve();
    });
  });

  it("uses the app thumbnail cache protocol for scoped timeline image previews", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          body: "photo.png",
          autoplayGifs: false,
          clientId: "client-1",
          url: "mxc://example/full-image",
          thumbnailUrl: "mxc://example/thumb-image",
          thumbnailMimeType: "image/jpeg",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const { src } = await vi.waitFor(() => {
      const rendered = requireRenderedImage(container);
      expect(rendered.src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
      return rendered;
    });
    const parsed = new URL(src);
    expect(parsed.searchParams.get("clientId")).toBe("client-1");
    expect(parsed.searchParams.get("source")).toBe("mxc://example/thumb-image");
    expect(parsed.searchParams.get("originalSource")).toBe("mxc://example/full-image");
    expect(parsed.searchParams.get("method")).toBe("scale");
    expect(parsed.searchParams.get("purpose")).toBe("timeline-image-preview");
  });

  it("falls back to the full image source if a cached thumbnail preview cannot decode", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          body: "photo.png",
          autoplayGifs: false,
          clientId: "client-1",
          url: "mxc://example/full-image",
          thumbnailUrl: "mxc://example/thumb-image",
          thumbnailMimeType: "image/jpeg",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const { image } = await vi.waitFor(() => {
      const rendered = requireRenderedImage(container);
      expect(rendered.src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
      return rendered;
    });

    await act(async () => {
      image.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/full-image");
    });
    expect(container.querySelector(".lucide-paperclip")).toBeNull();
  });

  it("uses saved image downloads for preview and file actions", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "photo.png",
      localUrl: "tungstn-media-download://local/photo",
      size: 4096,
    });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          url: "mxc://example/full-image",
          thumbnailUrl: "mxc://example/thumb-image",
          thumbnailMimeType: "image/jpeg",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(() => {
      const image = container.querySelector<HTMLImageElement>("img");
      expect(image?.getAttribute("src")).toBe("tungstn-media-download://local/photo");
    });

    await openRenderedImageContextMenu(container);
    const open = document.querySelector<HTMLElement>("[data-image-download-action='true']");
    const showInFolder = document.querySelector<HTMLElement>("[data-image-show-in-folder='true']");
    expect(open).not.toBeNull();
    expect(showInFolder).not.toBeNull();

    await selectContextMenuItem("[data-image-download-action='true']");
    await openRenderedImageContextMenu(container);
    await selectContextMenuItem("[data-image-show-in-folder='true']");

    const mediaKey = mockGetMediaDownloadStatus.mock.calls[0]?.[0];
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(mediaKey);
    expect(mockShowMediaDownload).toHaveBeenCalledWith(mediaKey);
  });

  it("keeps saved image messages rendered as images if the local preview cannot decode", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "image.png",
      localUrl: "tungstn-media-download://local/image",
      size: 4096,
    });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "image.png",
          autoplayGifs: false,
          url: "mxc://example/image",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(() => {
      const image = container.querySelector<HTMLImageElement>("img");
      expect(image?.getAttribute("src")).toBe("tungstn-media-download://local/image");
    });

    await act(async () => {
      container.querySelector<HTMLImageElement>("img")?.dispatchEvent(new Event("error"));
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      const image = container.querySelector<HTMLImageElement>("img");
      expectAccountMediaUrl(image?.getAttribute("src"), "mxc://example/image");
    });
    await openRenderedImageContextMenu(container);
    expect(document.querySelector("[data-image-download-action='true']")).not.toBeNull();
    expect(container.querySelector(".lucide-paperclip")).toBeNull();
  });

  it("copies the original image from both the timeline gutter and the clicked preview dialog", async () => {
    const originalBytes = "original-full-res-png-bytes";
    mockFetchMedia.mockResolvedValue({
      data: window.btoa(originalBytes),
      mimeType: "image/png",
    });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          url: "mxc://example/full-image",
          thumbnailUrl: "mxc://example/thumb-image",
          thumbnailMimeType: "image/jpeg",
          mimeType: "image/png",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    // Timeline shows the thumbnail preview, not the full image.
    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
    });

    const timelineCopy = container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']");
    expect(timelineCopy).not.toBeNull();

    await act(async () => {
      timelineCopy!.click();
    });
    await flushPromises();

    // Clicking the timeline copy button fetches the original URL (never thumbnail) and does not open the dialog.
    expect(mockFetchMedia).toHaveBeenCalledExactlyOnceWith("client-1", "mxc://example/full-image");
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(originalBytes);
    expect(document.querySelector("[data-image-preview-copy-action='true']")).toBeNull();

    // Opening the fullscreen image preview exposes a copy button that also copies the original image.
    const viewButton = container.querySelector<HTMLButtonElement>('button[aria-label="View image"]');
    expect(viewButton).not.toBeNull();
    await act(async () => {
      viewButton!.click();
    });
    await flushPromises();

    const previewCopy = document.querySelector<HTMLButtonElement>("[data-image-preview-copy-action='true']");
    expect(previewCopy).not.toBeNull();
    await act(async () => {
      previewCopy!.click();
    });
    await flushPromises();

    expect(mockFetchMedia).toHaveBeenCalledTimes(2);
    expect(mockFetchMedia).toHaveBeenLastCalledWith("client-1", "mxc://example/full-image");
    expect(mockWriteClipboardImage).toHaveBeenCalledTimes(2);
  });

  it("decrypts and copies the original encrypted image when the timeline shows a cached thumbnail", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-original" } });
    const decryptedOriginal = "decrypted-original-image";
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa(decryptedOriginal),
      mimeType: "image/webp",
    });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "secret.webp",
          autoplayGifs: false,
          url: "",
          sourceJson,
          mimeType: "image/webp",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
    });
    expect(mockFetchMediaSource).not.toHaveBeenCalled();

    const timelineCopy = container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']");
    expect(timelineCopy).not.toBeNull();
    await act(async () => {
      timelineCopy!.click();
    });
    await flushPromises();

    expect(mockFetchMediaSource).toHaveBeenCalledExactlyOnceWith("client-1", sourceJson);
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(decryptedOriginal);
  });

  it("copies already-downloaded images directly via main-process media-download-copy-image without readMediaDownload or fetchMedia", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "photo.png",
      localUrl: "tungstn-media-download://local/photo",
      size: 4096,
    });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          url: "mxc://example/full-image",
          thumbnailUrl: "mxc://example/thumb-image",
          mimeType: "image/png",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"))
        .toBe("tungstn-media-download://local/photo");
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']")!.click();
    });
    await flushPromises();

    const expectedMediaKey = mockGetMediaDownloadStatus.mock.calls[0]?.[0] as string;
    expect(mockCopyMediaDownloadImage).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey: expectedMediaKey,
    });
    expect(mockReadMediaDownload).not.toHaveBeenCalled();
    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    expect(mockWriteClipboardImage).not.toHaveBeenCalled();
  });

  it("falls back to non-downloaded copy only when copyMediaDownloadImage reports [missing]", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "photo.png",
      localUrl: "tungstn-media-download://local/photo",
      size: 4096,
    });
    mockCopyMediaDownloadImage.mockRejectedValueOnce(
      new Error("Error invoking remote method 'media-download-copy-image': Error: [missing] Media download not found"),
    );
    mockFetchMedia.mockResolvedValue({
      data: window.btoa("fallback-network-bytes"),
      mimeType: "image/png",
    });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          url: "mxc://example/full-image",
          mimeType: "image/png",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"))
        .toBe("tungstn-media-download://local/photo");
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']")!.click();
    });
    await flushPromises();

    expect(mockCopyMediaDownloadImage).toHaveBeenCalledOnce();
    expect(mockReadMediaDownload).not.toHaveBeenCalled();
    expect(mockFetchMedia).toHaveBeenCalledExactlyOnceWith("client-1", "mxc://example/full-image");
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe("fallback-network-bytes");
  });

  it.each([
    [
      "clipboard_png_too_large",
      "Image is too large to copy to the clipboard as PNG. Download it instead.",
    ],
    [
      "input_too_large",
      "Image is too large to copy to the clipboard. Download it instead.",
    ],
    [
      "unsupported_image",
      "This image format or size cannot be copied to the clipboard.",
    ],
    [
      "unsupported_format",
      "This image format or size cannot be copied to the clipboard.",
    ],
    [
      "decode_failed",
      "Could not decode this image for the clipboard.",
    ],
    [
      "worker_failed",
      "Could not copy to clipboard. Please try again.",
    ],
  ] as const)(
    "never falls back on [%s] from copyMediaDownloadImage and surfaces the dedicated error toast",
    async (errorCode, expectedToast) => {
      mockGetMediaDownloadStatus.mockResolvedValue({
        downloaded: true,
        downloadedAt: Date.now(),
        filename: "photo.jpg",
        localUrl: "tungstn-media-download://local/photo",
        size: 4096,
      });
      mockCopyMediaDownloadImage.mockRejectedValueOnce(
        new Error(`Error invoking remote method 'media-download-copy-image': RemoteImageError: [${errorCode}] failed`),
      );
      const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

      await act(async () => {
        root.render(
          createElement(ImageMessage, {
            clientId: "client-1",
            body: "photo.jpg",
            autoplayGifs: false,
            url: "mxc://example/full-image",
            mimeType: "image/jpeg",
            width: 320,
            height: 240,
            previewMedia: true,
          }),
        );
      });

      await vi.waitFor(() => {
        expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"))
          .toBe("tungstn-media-download://local/photo");
      });

      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']")!.click();
      });
      await flushPromises();

      expect(mockCopyMediaDownloadImage).toHaveBeenCalledOnce();
      expect(mockReadMediaDownload).not.toHaveBeenCalled();
      expect(mockFetchMedia).not.toHaveBeenCalled();
      expect(mockFetchMediaSource).not.toHaveBeenCalled();
      expect(mockWriteClipboardImage).not.toHaveBeenCalled();
      expect(toastErrorSpy).toHaveBeenCalledWith(expectedToast);
    },
  );

  it("surfaces the dedicated clipboard_png_too_large toast when writeClipboardImage rejects on non-downloaded images", async () => {
    mockFetchMedia.mockResolvedValue({
      data: window.btoa("dense-jpeg-bytes"),
      mimeType: "image/jpeg",
    });
    mockWriteClipboardImage.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'clipboard-write-image': RemoteImageError: [clipboard_png_too_large] Clipboard image exceeds byte limit when encoded as PNG",
      ),
    );
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "dense.jpg",
          autoplayGifs: false,
          url: "mxc://example/dense-jpeg",
          mimeType: "image/jpeg",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => requireRenderedImage(container));

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']")!.click();
    });
    await flushPromises();

    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    expect(toastErrorSpy).toHaveBeenCalledWith(
      "Image is too large to copy to the clipboard as PNG. Download it instead.",
    );
  });

  it("reuses the already-loaded encrypted Blob on copy without re-fetching fetch_media_source", async () => {
    mockRegisterEncryptedThumbnailSource.mockRejectedValueOnce(new Error("no thumbnail cache"));
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-inline" } });
    const decryptedOriginal = "already-loaded-encrypted-png-bytes";
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa(decryptedOriginal),
      mimeType: "image/png",
    });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "secret.png",
          autoplayGifs: false,
          url: "",
          sourceJson,
          mimeType: "image/png",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"))
        .toBe("blob:encrypted-image");
    });
    expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']")!.click();
    });
    await flushPromises();

    // Must reuse the already-allocated Blob rather than triggering a second fetch_media_source IPC!
    expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(decryptedOriginal);
  });

  it("reuses the viewer-loaded encrypted Blob when copying from the fullscreen preview dialog", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-viewer" } });
    const decryptedOriginal = "viewer-loaded-encrypted-bytes";
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa(decryptedOriginal),
      mimeType: "image/png",
    });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "viewer.png",
          autoplayGifs: false,
          url: "",
          sourceJson,
          mimeType: "image/png",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    // Initially uses cached encrypted thumbnail without fetching full original.
    await vi.waitFor(() => {
      expect(requireRenderedImage(container).src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
    });
    expect(mockFetchMediaSource).not.toHaveBeenCalled();

    // Open fullscreen viewer -> triggers single fetchMediaSource and creates Blob.
    const viewButton = container.querySelector<HTMLButtonElement>('button[aria-label="View image"]');
    expect(viewButton).not.toBeNull();
    await act(async () => {
      viewButton!.click();
    });
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);
      expect(document.querySelector<HTMLButtonElement>("[data-image-preview-copy-action='true']")).not.toBeNull();
    });
    await flushPromises();

    // Clicking Copy in the preview dialog must reuse the already-loaded Blob with 0 extra fetches.
    await act(async () => {
      document.querySelector<HTMLButtonElement>("[data-image-preview-copy-action='true']")!.click();
    });
    await flushPromises();

    expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe(decryptedOriginal);
  });

  it("rejects an oversized loaded encrypted Blob before calling blob.arrayBuffer()", async () => {
    mockRegisterEncryptedThumbnailSource.mockRejectedValueOnce(new Error("no thumbnail cache"));
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/oversized-blob" } });
    mockFetchMediaSource.mockResolvedValue({
      data: window.btoa("small-placeholder"),
      mimeType: "image/png",
    });

    const sizeSpy = vi.spyOn(Blob.prototype, "size", "get").mockReturnValue(MAX_CLIPBOARD_IMAGE_BYTES + 1);
    const arrayBufferSpy = vi.spyOn(Blob.prototype, "arrayBuffer");
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "");

    try {
      await act(async () => {
        root.render(
          createElement(ImageMessage, {
            clientId: "client-1",
            body: "huge.png",
            autoplayGifs: false,
            url: "",
            sourceJson,
            mimeType: "image/png",
            width: 320,
            height: 240,
            previewMedia: true,
          }),
        );
      });

      await vi.waitFor(async () => {
        await act(async () => { await Promise.resolve(); });
        expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"))
          .toBe("blob:encrypted-image");
      });
      expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);

      await act(async () => {
        container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']")!.click();
      });
      await flushPromises();

      expect(arrayBufferSpy).not.toHaveBeenCalled();
      expect(mockFetchMediaSource).toHaveBeenCalledTimes(1);
      expect(mockWriteClipboardImage).not.toHaveBeenCalled();
      expect(toastErrorSpy).toHaveBeenCalledWith(
        "Image is too large to copy to the clipboard. Download it instead.",
      );
    } finally {
      sizeSpy.mockRestore();
    }
  });

  it("caps decodeDataImageUrl at MAX_CLIPBOARD_IMAGE_BYTES before invoking window.atob", () => {
    const atobSpy = vi.spyOn(window, "atob");
    const overLimitBase64 = "A".repeat(maxBase64LengthForBytes(MAX_CLIPBOARD_IMAGE_BYTES) + 4);

    let caught: unknown;
    try {
      decodeDataImageUrl(`data:image/png;base64,${overLimitBase64}`);
    } catch (error) {
      caught = error;
    }

    expect(isClipboardImageError(caught)).toBe(true);
    expect(caught).toBeInstanceOf(ClipboardImageError);
    expect((caught as ClipboardImageError).code).toBe("input_too_large");
    expect(atobSpy).not.toHaveBeenCalled();

    // Exact boundary + 1 byte (same padded 4-char length, single "=" padding) is also rejected before atob.
    const oneByteOverBase64 = `${"A".repeat(maxBase64LengthForBytes(MAX_CLIPBOARD_IMAGE_BYTES) - 1)}=`;
    let boundaryCaught: unknown;
    try {
      decodeDataImageUrl(`data:image/png;base64,${oneByteOverBase64}`);
    } catch (error) {
      boundaryCaught = error;
    }
    expect(isClipboardImageError(boundaryCaught)).toBe(true);
    expect((boundaryCaught as ClipboardImageError).code).toBe("input_too_large");
    expect(atobSpy).not.toHaveBeenCalled();
  });

  it("rethrows too_large from readMediaDownload in fetchPlayableMediaBytes without falling back to network", async () => {
    mockReadMediaDownload.mockResolvedValue({
      ok: false,
      reason: "too_large",
    });

    await expect(
      fetchPlayableMediaBytes({
        clientId: "client-1",
        localMediaKey: `client-1~sha256:${"a".repeat(64)}`,
        localUrl: "tungstn-media-download://local/huge",
        url: "mxc://example/huge-image",
      }),
    ).rejects.toBeInstanceOf(MediaDownloadReadError);

    expect(mockReadMediaDownload).toHaveBeenCalledOnce();
    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
  });
});
