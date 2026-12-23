// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupMediaRendererElectronApi,
  cleanupMediaRendererTestRoot,
  createMediaRendererTestRoot,
  emitMediaDownloadFinished,
  flushPromises,
  installMediaRendererElectronApi,
  loadDownloadIframeAndReadPostMessage,
  mockFetchMedia,
  mockFetchMediaSource,
  mockGetMediaDownloadStatus,
  mockOpenMediaDownload,
  mockRegisterMediaDownloadIntent,
  mockShowMediaDownload,
  resetMediaRendererMocks,
  type MediaRendererTestRoot,
} from "./media-message-test-harness";
import { FileMessage } from "./media/file-message";

describe("FileMessage", () => {
  let testRoot: MediaRendererTestRoot;
  let container: HTMLDivElement;
  let root: MediaRendererTestRoot["root"];

  beforeEach(() => {
    testRoot = createMediaRendererTestRoot();
    container = testRoot.container;
    root = testRoot.root;
    resetMediaRendererMocks();
    installMediaRendererElectronApi();
  });

  afterEach(async () => {
    await cleanupMediaRendererTestRoot(testRoot);
    cleanupMediaRendererElectronApi();
  });

  it("renders plain file messages as download buttons", async () => {
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "archive.tar.gz",
          url: "mxc://example/archive",
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    expect(container.querySelector("a")).toBeNull();
    const button = container.querySelector<HTMLButtonElement>("button");
    expect(button?.textContent).toContain("archive.tar.gz");
    expect(button?.textContent).toContain("4.0 KB");
    expect(button?.textContent).toContain("Download");

    await vi.waitFor(() => expect(button?.disabled).toBe(false));

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });

    expect(mockFetchMedia).toHaveBeenCalledWith("client-1", "mxc://example/archive");
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    await flushPromises();
    expect(mockRegisterMediaDownloadIntent).toHaveBeenCalledWith({
      ticket: expect.any(String),
      filename: "archive.tar.gz",
      mediaKey: expect.stringMatching(/^client-1~(sha256|fnv1a):/),
    });
  });

  it("shows send-queue local files as uploading instead of downloadable", async () => {
    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "archive.tar.gz",
          url: "mxc://send-queue.localhost/upload-id",
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    const button = container.querySelector<HTMLButtonElement>("button");
    expect(button?.disabled).toBe(true);
    expect(button?.textContent).toContain("archive.tar.gz");
    expect(button?.textContent).toContain("Uploading...");
    expect(button?.textContent).not.toContain("Download");

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });

    expect(mockFetchMedia).not.toHaveBeenCalled();
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    expect(mockRegisterMediaDownloadIntent).not.toHaveBeenCalled();
  });

  it("posts tokenized sandbox downloads with conservative filenames", async () => {
    const craftedFilename = "\u202E../bad\u0001/name\\      .txt";

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: craftedFilename,
          url: "mxc://example/crafted-file",
          size: 4096,
          previewMedia: false,
        }),
      );
    });

    const button = container.querySelector<HTMLButtonElement>("button");
    expect(button?.querySelector("bdi.shrink-0")?.textContent).toBe(".txt");
    expect(button?.textContent).not.toContain("\u202e");
    await vi.waitFor(() => expect(button?.disabled).toBe(false));

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });

    await flushPromises();
    const { data } = await loadDownloadIframeAndReadPostMessage();
    expect(data).toMatchObject({
      auto: true,
      download: "_bad_name_ .txt",
      textContent: "_bad_name_ .txt",
    });
  });

  it("downloads encrypted file messages only after clicking the file chip", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted-file" } });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "secret.tar.gz",
          url: "",
          sourceJson,
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    const button = container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(button?.disabled).toBe(false));

    await act(async () => {
      button?.click();
      await Promise.resolve();
    });

    expect(mockFetchMediaSource).toHaveBeenCalledWith("client-1", sourceJson);
    expect(mockFetchMedia).not.toHaveBeenCalled();
    await flushPromises();
    expect(mockRegisterMediaDownloadIntent).toHaveBeenCalledWith({
      ticket: expect.any(String),
      filename: "secret.tar.gz",
      mediaKey: expect.stringMatching(/^client-1~(sha256|fnv1a):/),
    });
  });

  it("shows a subdued progress line while a file download is pending", async () => {
    let resolveFetch: (value: { data: string; mimeType: string }) => void = () => {};
    mockFetchMedia.mockImplementationOnce(() => (
      new Promise<{ data: string; mimeType: string }>((resolve) => {
        resolveFetch = resolve;
      })
    ));

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "archive.tar.gz",
          url: "mxc://example/archive",
          size: 4096,
          previewMedia: true,
        }),
      );
    });

    const button = container.querySelector<HTMLButtonElement>("button");
    await vi.waitFor(() => expect(button?.disabled).toBe(false));
    await act(async () => {
      button?.click();
      await Promise.resolve();
    });

    expect(button?.disabled).toBe(true);
    await vi.waitFor(() => {
      const progress = container.querySelector<HTMLElement>("[data-file-download-progress='true']");
      expect(progress).not.toBeNull();
      expect(progress?.getAttribute("aria-valuenow")).not.toBe("0");
      expect(progress?.querySelector("span")?.getAttribute("style")).toContain("scaleX");
    });

    await act(async () => {
      resolveFetch({
        data: window.btoa("file bytes"),
        mimeType: "application/octet-stream",
      });
      await Promise.resolve();
    });
    await loadDownloadIframeAndReadPostMessage();
    const intent = mockRegisterMediaDownloadIntent.mock.calls[0]?.[0] as { mediaKey: string };
    await act(async () => {
      emitMediaDownloadFinished({
        filename: "archive.tar.gz",
        mediaKey: intent.mediaKey,
        state: "completed",
      });
      await Promise.resolve();
    });

    expect(button?.disabled).toBe(false);
  });

  it("shows Open and Show in folder actions for downloaded allowlisted files", async () => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename: "notes.pdf",
      localUrl: "tungstn-media-download://local/notes",
      size: 4096,
    });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: "notes.pdf",
          url: "mxc://example/notes",
          size: 4096,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Downloaded");
      expect(container.querySelector("button")?.textContent).toContain("Open");
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(2);
    const [primary, showInFolder] = buttons;
    expect(showInFolder?.getAttribute("aria-label")).toBe("Show in folder");
    await act(async () => {
      primary?.click();
      await Promise.resolve();
    });
    await act(async () => {
      showInFolder?.click();
      await Promise.resolve();
    });

    const mediaKey = mockGetMediaDownloadStatus.mock.calls[0]?.[0];
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(mediaKey);
    expect(mockShowMediaDownload).toHaveBeenCalledWith(mediaKey);
  });

  it.each([
    { filename: "archive.tar.gz", mediaId: "archive", previewMedia: true },
    { filename: "notes.md", mediaId: "notes-md", previewMedia: false },
  ])("shows a single Show in folder action for downloaded reveal-only $filename", async ({ filename, mediaId, previewMedia }) => {
    mockGetMediaDownloadStatus.mockResolvedValue({
      downloaded: true,
      downloadedAt: Date.now(),
      filename,
      localUrl: "tungstn-media-download://local/reveal-only",
      size: 4096,
    });

    await act(async () => {
      root.render(
        createElement(FileMessage, {
          clientId: "client-1",
          body: filename,
          url: `mxc://example/${mediaId}`,
          size: 4096,
          previewMedia,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Downloaded");
      expect(container.querySelector("button")?.textContent).toContain("Show in folder");
    });

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(1);
    expect(container.querySelector("button[aria-label='Show in folder']")).toBeNull();
    await act(async () => {
      buttons[0]?.click();
      await Promise.resolve();
    });

    const mediaKey = mockGetMediaDownloadStatus.mock.calls[0]?.[0];
    expect(mockOpenMediaDownload).toHaveBeenCalledWith(mediaKey);
    expect(mockShowMediaDownload).not.toHaveBeenCalled();
  });
});
