// @vitest-environment happy-dom
import { expectAccountMediaUrl } from "./media-message-test-harness";
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupImageMessageTestEnvironment,
  emitMediaDownloadFinished,
  flushPromises,
  mockFetchMedia,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockOpenMediaDownload,
  mockReadMediaDownload,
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
  MediaDownloadReadError,
} from "./media/media-download-service";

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

  it("reuses a saved local download when copying an already-downloaded original image", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "photo.png",
      localUrl: "tungstn-media-download://local/photo",
      size: 4096,
    });
    mockReadMediaDownload.mockResolvedValue({
      ok: true,
      data: window.btoa("saved-original-disk-bytes"),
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

    expect(mockReadMediaDownload).toHaveBeenCalledOnce();
    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockWriteClipboardImage).toHaveBeenCalledOnce();
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(new TextDecoder().decode(copiedBytes)).toBe("saved-original-disk-bytes");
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
