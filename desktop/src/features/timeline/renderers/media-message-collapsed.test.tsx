// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupImageMessageTestEnvironment,
  emitMediaDownloadFinished,
  emitMediaDownloadProgress,
  flushPromises,
  mockCancelMediaDownload,
  mockCopyMediaDownloadFile,
  mockGetMediaDownloadStatus,
  mockOpenMediaDownload,
  mockShowMediaDownload,
  mockStartMediaDownload,
  setupImageMessageTestEnvironment,
  type ImageMessageTestEnvironment,
} from "./media-message-test-harness";
import { CollapsedImageMessage, ImageMessage } from "./media/image-message";

describe("ImageMessage collapsed rendering", () => {
  let environment: ImageMessageTestEnvironment;

  beforeEach(() => {
    environment = setupImageMessageTestEnvironment();
  });

  afterEach(async () => {
    await cleanupImageMessageTestEnvironment(environment);
  });

  it("does not render a media placeholder while download status is unresolved", async () => {
    let resolveDownloadStatus!: (status: {
      downloaded: boolean;
      downloadedAt: null;
      filename: null;
      localUrl: null;
      size: null;
    }) => void;
    mockGetMediaDownloadStatus.mockReturnValue(new Promise((resolve) => {
      resolveDownloadStatus = resolve;
    }));

    await act(async () => {
      environment.root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "reaction.gif",
          autoplayGifs: true,
          collapseImagesByDefault: true,
          url: "mxc://example.org/reaction",
          mimeType: "image/gif",
          isAnimated: true,
          width: null,
          height: null,
          previewMedia: true,
        }),
      );
      await Promise.resolve();
    });

    expect(environment.container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(environment.container.querySelector("[data-timeline-media-placeholder='true']")).toBeNull();

    await act(async () => {
      resolveDownloadStatus({
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      });
      await Promise.resolve();
    });

    expect(environment.container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(environment.container.querySelector("[data-timeline-media-placeholder='true']")).toBeNull();
  });
  it("keeps disclosure state and focus synchronized across expand and collapse", async () => {
    await act(async () => environment.root.render(createElement(ImageMessage, {
      clientId: "client-1",
      body: "image.png", autoplayGifs: false, collapseImagesByDefault: true,
      url: "mxc://example.org/image", mimeType: "image/png",
      width: 200, height: 100, previewMedia: true,
    })));
    const expand = environment.container.querySelector<HTMLButtonElement>("[data-image-expand-action]")!;
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    const id = expand.getAttribute("aria-controls")!;
    expect(document.getElementById(id)?.hidden).toBe(true);
    expand.focus();
    await act(async () => expand.click());
    const collapse = await vi.waitFor(() => {
      const control = environment.container.querySelector<HTMLButtonElement>("[data-image-collapse-action]");
      expect(control).not.toBeNull();
      return control!;
    });
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(collapse.getAttribute("aria-controls")).toBe(id);
    expect(document.activeElement).toBe(collapse);
    await act(async () => collapse.click());
    const restored = environment.container.querySelector<HTMLButtonElement>("[data-image-expand-action]")!;
    expect(restored.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(restored);
  });

  it("renders download, cancel, open, and show-in-folder actions on collapsed Matrix images", async () => {
    await act(async () => {
      environment.root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          collapseImagesByDefault: true,
          url: "mxc://example.org/collapsed-download",
          mimeType: "image/png",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const downloadButton = environment.container.querySelector<HTMLButtonElement>("[data-image-collapsed-download-action='true']");
    expect(downloadButton).not.toBeNull();
    await vi.waitFor(() => expect(downloadButton?.disabled).toBe(false));
    expect(downloadButton?.getAttribute("aria-label")).toBe("Download");

    await act(async () => {
      downloadButton!.click();
    });
    await flushPromises();

    expect(environment.container.querySelector("img")).toBeNull();
    expect(mockStartMediaDownload).toHaveBeenCalledWith(expect.objectContaining({
      clientId: "client-1",
      filename: "photo.png",
      url: "mxc://example.org/collapsed-download",
    }));
    const req = mockStartMediaDownload.mock.calls[0]?.[0] as { mediaKey: string };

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

    expect(environment.container.querySelector("[data-file-download-progress='true']")?.getAttribute("aria-valuenow")).toBe("50");
    const cancelButton = environment.container.querySelector<HTMLButtonElement>("[data-image-collapsed-cancel-action='true']");
    expect(cancelButton).not.toBeNull();
    await act(async () => {
      cancelButton!.click();
    });
    expect(mockCancelMediaDownload).toHaveBeenCalledWith({
      clientId: "client-1",
      downloadId: "11111111-1111-4111-8111-111111111111",
    });

    await act(async () => {
      emitMediaDownloadFinished({
        downloadId: "11111111-1111-4111-8111-111111111111",
        filename: "photo.png",
        localUrl: "tungstn-media-download://local/collapsed-photo",
        mediaKey: req.mediaKey,
        size: 1024,
        state: "completed",
      });
      await Promise.resolve();
    });

    expect(downloadButton?.getAttribute("aria-label")).toBe("Open");
    const showInFolder = environment.container.querySelector<HTMLButtonElement>("[data-image-collapsed-show-in-folder='true']");
    expect(showInFolder).not.toBeNull();

    await act(async () => {
      downloadButton!.click();
    });
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(req.mediaKey);

    await act(async () => {
      showInFolder!.click();
    });
    expect(mockShowMediaDownload).toHaveBeenCalledWith(req.mediaKey);
  });

  it("omits download actions on CollapsedImageMessage when download is omitted or unavailable", async () => {
    const onExpand = vi.fn();
    await act(async () => {
      environment.root.render(
        createElement(CollapsedImageMessage, {
          contentId: "remote-collapsed",
          filename: "https://example.org/remote.gif",
          imageType: "GIF",
          onExpand,
        }),
      );
    });

    expect(environment.container.querySelector("[data-media-download-action='true']")).toBeNull();
    expect(environment.container.querySelector("[data-image-expand-action='true']")).not.toBeNull();

    await act(async () => {
      environment.root.render(
        createElement(ImageMessage, {
          body: "remote.gif",
          autoplayGifs: false,
          collapseImagesByDefault: true,
          url: "https://example.org/remote.gif",
          externalPreviewData: "data:image/webp;base64,V0VCUA==",
          mimeType: "image/webp",
          width: 200,
          height: 100,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    expect(environment.container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(environment.container.querySelector("[data-image-collapsed-download-action='true']")).toBeNull();
  });

  it("renders Copy file on downloaded CollapsedImageMessage and calls copyMediaDownloadFile", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "photo.png",
      localUrl: "tungstn-media-download://local/collapsed-copy-file",
      size: 2048,
    });

    await act(async () => {
      environment.root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "photo.png",
          autoplayGifs: false,
          collapseImagesByDefault: true,
          url: "mxc://example.org/collapsed-copy-file",
          mimeType: "image/png",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const copyFileButton = await vi.waitFor(() => {
      const btn = environment.container.querySelector<HTMLButtonElement>("[data-image-collapsed-copy-file='true']");
      expect(btn).not.toBeNull();
      return btn!;
    });
    expect(copyFileButton.getAttribute("aria-label")).toBe("Copy file");

    const mediaKey = mockGetMediaDownloadStatus.mock.calls.at(-1)?.[0] as string;
    await act(async () => {
      copyFileButton.click();
      await Promise.resolve();
    });
    await flushPromises();

    expect(mockCopyMediaDownloadFile).toHaveBeenCalledExactlyOnceWith({
      clientId: "client-1",
      mediaKey,
    });
  });
});
