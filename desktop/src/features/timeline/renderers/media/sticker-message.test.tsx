// @vitest-environment happy-dom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupImageMessageTestEnvironment,
  flushPromises,
  installMockPosterImages,
  setupImageMessageTestEnvironment,
  type ImageMessageTestEnvironment,
} from "../media-message-test-harness";
import { AnimatedImagePlaybackHoverProvider } from "./animated-image-playback-context";
import { StickerMessage } from "./sticker-message";

function expectStaticThumbnailUrl(actual: string | null | undefined, source: string) {
  const parsed = new URL(actual ?? "");
  expect(parsed.protocol).toBe("tungstn-media-cache:");
  expect(parsed.hostname).toBe("thumbnail");
  expect(parsed.searchParams.get("clientId")).toBe("client-1");
  expect(parsed.searchParams.get("source")).toBe(source);
  expect(parsed.searchParams.get("originalSource")).toBe(source);
  expect(parsed.searchParams.get("animated")).toBe("false");
  expect(parsed.searchParams.get("method")).toBe("scale");
}

function expectPlaybackMediaUrl(actual: string | null | undefined, source: string) {
  const parsed = new URL(actual ?? "");
  expect(parsed.protocol).toBe("tungstn-media-playback:");
  expect(parsed.hostname).toBe("media");
  expect(parsed.searchParams.get("clientId")).toBe("client-1");
  expect(parsed.searchParams.get("source")).toBe(source);
}

describe("StickerMessage animation playback", () => {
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

  it("pauses stickers with animated=false thumbnail when autoplay is disabled and animates on direct or ancestor hover", async () => {
    const stickerUrl = "mxc://example/animated-sticker";

    await act(async () => {
      root.render(
        <AnimatedImagePlaybackHoverProvider active={false}>
          <StickerMessage
            clientId="client-1"
            body="wave sticker"
            url={stickerUrl}
            previewMedia
            autoplayGifs={false}
          />
        </AnimatedImagePlaybackHoverProvider>,
      );
    });

    const sticker = container.querySelector<HTMLElement>("[data-timeline-sticker='true']");
    expect(sticker).not.toBeNull();
    expectStaticThumbnailUrl(sticker?.querySelector("img")?.getAttribute("src"), stickerUrl);

    await act(async () => {
      sticker?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expectPlaybackMediaUrl(sticker?.querySelector("img")?.getAttribute("src"), stickerUrl);

    await act(async () => {
      sticker?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    expectStaticThumbnailUrl(sticker?.querySelector("img")?.getAttribute("src"), stickerUrl);

    await act(async () => {
      root.render(
        <AnimatedImagePlaybackHoverProvider active>
          <StickerMessage
            clientId="client-1"
            body="wave sticker"
            url={stickerUrl}
            previewMedia
            autoplayGifs={false}
          />
        </AnimatedImagePlaybackHoverProvider>,
      );
    });
    expectPlaybackMediaUrl(sticker?.querySelector("img")?.getAttribute("src"), stickerUrl);
  });

  it("animates immediately when autoplayGifs is true and pauses when the window loses focus", async () => {
    const stickerUrl = "mxc://example/party-sticker";

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "party sticker",
          url: stickerUrl,
          previewMedia: true,
          autoplayGifs: true,
        }),
      );
    });

    expectPlaybackMediaUrl(container.querySelector("img")?.getAttribute("src"), stickerUrl);

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await Promise.resolve();
    });
    expectStaticThumbnailUrl(container.querySelector("img")?.getAttribute("src"), stickerUrl);

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expectPlaybackMediaUrl(container.querySelector("img")?.getAttribute("src"), stickerUrl);
  });

  it("falls back to a static canvas poster if the static thumbnail fails while paused", async () => {
    const posterImages = installMockPosterImages();
    const originalGetContext = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, "getContext");
    Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
      configurable: true,
      value: vi.fn(() => ({
        clearRect: vi.fn(),
        drawImage: vi.fn(),
      })),
    });

    try {
      const stickerUrl = "mxc://example/unthumbnailable-sticker";
      await act(async () => {
        root.render(
          createElement(StickerMessage, {
            clientId: "client-1",
            body: "fallback sticker",
            url: stickerUrl,
            previewMedia: true,
            autoplayGifs: false,
          }),
        );
      });

      const initialImg = container.querySelector<HTMLImageElement>("img");
      expectStaticThumbnailUrl(initialImg?.getAttribute("src"), stickerUrl);

      await act(async () => {
        initialImg?.dispatchEvent(new Event("error"));
      });
      await flushPromises();

      await vi.waitFor(() => {
        expect(posterImages.length).toBeGreaterThan(0);
      });

      await act(async () => {
        posterImages[0]?.onerror?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      if (posterImages[1]) {
        posterImages[1].naturalWidth = 256;
        posterImages[1].naturalHeight = 256;
        posterImages[1].width = 256;
        posterImages[1].height = 256;
      }

      await act(async () => {
        posterImages[1]?.onload?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      const canvas = container.querySelector<HTMLCanvasElement>("[data-timeline-canvas-poster='true']");
      expect(canvas).not.toBeNull();
      expect(container.querySelector("img")).toBeNull();

      const sticker = container.querySelector<HTMLElement>("[data-timeline-sticker='true']");
      await act(async () => {
        sticker?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });
      expectPlaybackMediaUrl(container.querySelector("img")?.getAttribute("src"), stickerUrl);

      await act(async () => {
        sticker?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      });
      expect(container.querySelector("[data-timeline-canvas-poster='true']")).not.toBeNull();
    } finally {
      if (originalGetContext) {
        Object.defineProperty(HTMLCanvasElement.prototype, "getContext", originalGetContext);
      } else {
        Reflect.deleteProperty(HTMLCanvasElement.prototype, "getContext");
      }
    }
  });

  it("rejects non-MXC URLs and renders a FileMessage fallback when previewMedia is disabled", async () => {
    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "unsafe sticker",
          url: "https://evil.example/sticker.webp",
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("unsafe sticker");

    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "hidden sticker",
          url: "mxc://example/sticker",
          previewMedia: false,
          autoplayGifs: false,
        }),
      );
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("hidden sticker");
  });

  it("exposes a focusable sticker container and animates on focus/blur when autoplay is disabled", async () => {
    const stickerUrl = "mxc://example/focus-sticker";
    await act(async () => {
      root.render(
        createElement(StickerMessage, {
          clientId: "client-1",
          body: "focus sticker",
          url: stickerUrl,
          previewMedia: true,
          autoplayGifs: false,
        }),
      );
    });

    const sticker = container.querySelector<HTMLElement>("[data-timeline-sticker='true']");
    expect(sticker?.getAttribute("tabindex")).toBe("0");
    expectStaticThumbnailUrl(container.querySelector("img")?.getAttribute("src"), stickerUrl);

    await act(async () => {
      sticker?.focus();
    });
    expectPlaybackMediaUrl(container.querySelector("img")?.getAttribute("src"), stickerUrl);

    await act(async () => {
      sticker?.blur();
    });
    expectStaticThumbnailUrl(container.querySelector("img")?.getAttribute("src"), stickerUrl);

    await act(async () => {
      sticker?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      sticker?.focus();
      sticker?.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    expectStaticThumbnailUrl(container.querySelector("img")?.getAttribute("src"), stickerUrl);
  });
});
