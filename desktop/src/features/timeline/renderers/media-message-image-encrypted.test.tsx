// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupImageMessageTestEnvironment,
  flushPromises,
  mockFetchMediaSource,
  mockRegisterEncryptedThumbnailSource,
  requireRenderedImage,
  setupImageMessageTestEnvironment,
  type ImageMessageTestEnvironment,
} from "./media-message-test-harness";
import { ImageMessage } from "./media/image-message";

describe("ImageMessage encrypted media", () => {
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

  it("fetches the scoped encrypted original if thumbnail registration fails", async () => {
    mockRegisterEncryptedThumbnailSource.mockRejectedValueOnce(new Error("fixture"));
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted" } });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "encrypted.png",
          autoplayGifs: false,
          url: "",
          sourceJson,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    // The download-status lookup awaits native WebCrypto hashing, which need
    // not finish in one microtask turn under load.
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(mockFetchMediaSource).toHaveBeenCalledWith("client-1", sourceJson);
      expect(container.querySelector("img")?.getAttribute("src"))
        .toBe("blob:encrypted-image");
    });
  });

  it("uses the thumbnail cache protocol for encrypted timeline image previews", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted" } });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          body: "encrypted.png",
          autoplayGifs: false,
          clientId: "client-1",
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

    expect(mockRegisterEncryptedThumbnailSource).toHaveBeenCalledWith({
      clientId: "client-1",
      sourceJson,
    });
    expect(mockFetchMediaSource).not.toHaveBeenCalled();
    const { src } = await vi.waitFor(() => {
      const rendered = requireRenderedImage(container);
      expect(rendered.src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
      return rendered;
    });
    const parsed = new URL(src);
    expect(parsed.searchParams.get("encryptedSourceToken")).toBe("a".repeat(64));
    expect(parsed.searchParams.get("source")).toBeNull();
  });

  it("falls back to the full encrypted image if a cached encrypted thumbnail cannot decode", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted" } });

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          body: "encrypted.png",
          autoplayGifs: false,
          clientId: "client-1",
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

    expect(mockFetchMediaSource).toHaveBeenCalledWith("client-1", sourceJson);
    expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe("blob:encrypted-image");
  });

  it("reserves the intrinsic image box while encrypted media is loading", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted" } });
    mockRegisterEncryptedThumbnailSource.mockReturnValueOnce(new Promise(() => {}));

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "encrypted.png",
          autoplayGifs: false,
          url: "",
          sourceJson,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    const placeholder = container.querySelector<HTMLElement>("[data-timeline-media-placeholder='true']");
    expect(placeholder?.style.width).toBe("320px");
    expect(placeholder?.style.aspectRatio).toBe("320 / 240");
  });

  it("uses a skeleton placeholder while encrypted media is loading", async () => {
    const sourceJson = JSON.stringify({ file: { url: "mxc://example/encrypted" } });
    mockRegisterEncryptedThumbnailSource.mockReturnValueOnce(new Promise(() => {}));

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "encrypted.png",
          autoplayGifs: false,
          url: "",
          sourceJson,
          blurhash: "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    const placeholder = container.querySelector<HTMLElement>("[data-timeline-media-placeholder='true']");
    expect(placeholder?.className).toContain("animate-pulse");
    expect(placeholder?.style.background).toBe("");
  });
});
