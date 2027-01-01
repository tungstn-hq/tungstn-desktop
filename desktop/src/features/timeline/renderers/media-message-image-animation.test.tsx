// @vitest-environment happy-dom
import { expectAccountMediaUrl } from "./media-message-test-harness";
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupImageMessageTestEnvironment,
  flushPromises,
  installMockPosterImages,
  requireRenderedImage,
  setupImageMessageTestEnvironment,
  type ImageMessageTestEnvironment,
} from "./media-message-test-harness";
import { ImageMessage, isAllowedSameOriginBlobUrl } from "./media/image-message";

describe("ImageMessage animation previews", () => {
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

  it.each(["https://external.example/image.gif", "tungstn-media-playback://media?clientId=other"])(
    "renders a placeholder for peer-supplied non-MXC image sources (%s)", async (url) => {
      await act(async () => root.render(<ImageMessage clientId="client-1" body="Picture" autoplayGifs
        url={url} thumbnailUrl={url} width={100} height={100} previewMedia />));
      await flushPromises();
      expect(container.querySelector("img, a[href]")).toBeNull();
      expect(container.textContent).toBe("Picture");
    },
  );

  it("uses a static poster for animated images until hover when autoplay is disabled", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "reaction.gif",
          autoplayGifs: false,
          url: "mxc://example/full-gif",
          thumbnailUrl: "mxc://example/static-poster",
          mimeType: "image/gif",
          thumbnailMimeType: "image/jpeg",
          isAnimated: true,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/static-poster");
    });
    const image = container.querySelector<HTMLImageElement>("img");
    const button = container.querySelector<HTMLButtonElement>("button");
    const pausedBadge = container.querySelector<HTMLElement>("[data-timeline-paused-gif-badge='true']");
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();
    expect(pausedBadge).not.toBeNull();
    expect(pausedBadge?.textContent).toBe("GIF");
    expect(pausedBadge?.dataset.state).toBe("visible");
    expect(pausedBadge?.className).toContain("opacity-100");
    expect(pausedBadge?.className).toContain("pointer-events-none");

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });

    expectAccountMediaUrl(image?.getAttribute("src"), "mxc://example/full-gif");
    expect(container.querySelector("[data-timeline-gif-badge='true']")).not.toBeNull();
    expect(pausedBadge?.dataset.state).toBe("hidden");
    expect(pausedBadge?.className).toContain("opacity-0");

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });

    expectAccountMediaUrl(image?.getAttribute("src"), "mxc://example/static-poster");
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();
    expect(pausedBadge?.dataset.state).toBe("visible");
    expect(pausedBadge?.className).toContain("opacity-100");
  });

  it("shows a WEBP paused pill for animated WebP images when paused and hides it when autoplay is enabled or hovered", async () => {
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "dance.webp",
          autoplayGifs: false,
          url: "mxc://example/full-webp",
          thumbnailUrl: "mxc://example/static-poster",
          mimeType: "image/webp",
          thumbnailMimeType: "image/jpeg",
          isAnimated: true,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/static-poster");
    });

    const pausedBadge = container.querySelector<HTMLElement>("[data-timeline-paused-gif-badge='true']");
    expect(pausedBadge?.textContent).toBe("WEBP");
    expect(pausedBadge?.dataset.state).toBe("visible");
    expect(pausedBadge?.className).toContain("opacity-100");
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "dance.webp",
          autoplayGifs: true,
          url: "mxc://example/full-webp",
          thumbnailUrl: "mxc://example/static-poster",
          mimeType: "image/webp",
          thumbnailMimeType: "image/jpeg",
          isAnimated: true,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/full-webp");
    });
    expect(container.querySelector<HTMLElement>("[data-timeline-paused-gif-badge='true']")?.dataset.state).toBe("hidden");
    expect(container.querySelector<HTMLElement>("[data-timeline-paused-gif-badge='true']")?.className).toContain("opacity-0");
  });

  it("uses the animated source immediately when autoplay is enabled and focused", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "reaction.gif",
          autoplayGifs: true,
          url: "mxc://example/full-gif",
          thumbnailUrl: "mxc://example/static-poster",
          mimeType: "image/gif",
          thumbnailMimeType: "image/jpeg",
          isAnimated: true,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/full-gif");
    });
  });

  it("collapses and expands image previews from the collapse action", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "reaction.gif",
          autoplayGifs: true,
          url: "mxc://example/full-gif",
          mimeType: "image/gif",
          isAnimated: true,
          width: 320,
          height: 240,
          size: 1234,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/full-gif");
    });

    const collapse = container.querySelector<HTMLButtonElement>("[data-image-collapse-action='true']");
    expect(collapse).not.toBeNull();

    await act(async () => {
      collapse?.click();
    });

    expect(container.querySelector("img")).toBeNull();
    const collapsed = container.querySelector<HTMLElement>("[data-image-collapsed='true']");
    expect(collapsed).not.toBeNull();
    expect(container.textContent).toContain("reaction.gif");
    expect(container.textContent).toContain("GIF");
    expect(container.textContent).toContain("1.2 KB");

    const expand = container.querySelector<HTMLButtonElement>("[data-image-expand-action='true']");
    expect(expand).not.toBeNull();

    await act(async () => {
      expand?.click();
    });

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/full-gif");
    });
  });

  it("starts image previews collapsed when collapse by default is enabled", async () => {
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "reaction.gif",
          autoplayGifs: true,
          collapseImagesByDefault: true,
          url: "mxc://example/full-gif",
          mimeType: "image/gif",
          isAnimated: true,
          width: 320,
          height: 240,
          size: 1234,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("reaction.gif");
    expect(container.textContent).toContain("GIF");

    await act(async () => {
      container.querySelector<HTMLButtonElement>("[data-image-expand-action='true']")?.click();
    });

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/full-gif");
    });
  });

  it("does not infer regular PNG screenshots as animated images", async () => {
    const posterImages = installMockPosterImages();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "image.png",
          autoplayGifs: true,
          url: "mxc://example/screenshot",
          mimeType: "image/png",
          isAnimated: null,
          width: 3841,
          height: 2381,
          previewMedia: true,
        }),
      );
    });

    await vi.waitFor(() => {
      expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/screenshot");
    });
    expect(posterImages).toHaveLength(0);
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();
    expect(container.querySelector("[data-timeline-paused-gif-badge='true']")).toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await Promise.resolve();
    });

    expectAccountMediaUrl(container.querySelector<HTMLImageElement>("img")?.getAttribute("src"), "mxc://example/screenshot");
    expect(posterImages).toHaveLength(0);
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();
    expect(container.querySelector("[data-timeline-paused-gif-badge='true']")).toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
  });

  it("uses thumbnail previews for large PNG screenshots without treating them as animated", async () => {
    const posterImages = installMockPosterImages();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      root.render(
        createElement(ImageMessage, {
          body: "image.png",
          autoplayGifs: true,
          clientId: "client-1",
          url: "mxc://example/screenshot",
          mimeType: "image/png",
          isAnimated: null,
          width: 3841,
          height: 2381,
          previewMedia: true,
        }),
      );
    });

    const { src: cachedSrc } = await vi.waitFor(() => {
      const rendered = requireRenderedImage(container);
      expect(rendered.src.startsWith("tungstn-media-cache://thumbnail?")).toBe(true);
      return rendered;
    });
    expect(new URL(cachedSrc).searchParams.get("source")).toBe("mxc://example/screenshot");
    expect(posterImages).toHaveLength(0);
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await Promise.resolve();
    });

    expect(requireRenderedImage(container).src).toBe(cachedSrc);
    expect(posterImages).toHaveLength(0);
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
  });

  it("renders a display-only canvas poster when CORS poster export is blocked", async () => {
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
      await act(async () => {
        root.render(
          createElement(ImageMessage, {
            clientId: "client-1",
            body: "reaction.gif",
            autoplayGifs: false,
            url: "https://example.org/full.gif",
            externalPreviewData: "data:image/webp;base64,V0VCUA==",
            mimeType: "image/gif",
            isAnimated: true,
            width: null,
            height: null,
            previewMedia: true,
          }),
        );
      });
      await flushPromises();

      await vi.waitFor(() => {
        expect(posterImages[0]?.crossOrigin).toBe("anonymous");
      });

      await act(async () => {
        posterImages[0]?.onerror?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(posterImages[1]?.crossOrigin).toBe("");
      if (posterImages[1]) {
        posterImages[1].naturalWidth = 500;
        posterImages[1].naturalHeight = 334;
        posterImages[1].width = 500;
        posterImages[1].height = 334;
      }

      await act(async () => {
        posterImages[1]?.onload?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      const canvas = container.querySelector<HTMLCanvasElement>("[data-timeline-canvas-poster='true']");
      const button = container.querySelector<HTMLButtonElement>("button");
      expect(canvas).not.toBeNull();
      expect(canvas?.width).toBe(400);
      expect(canvas?.height).toBe(267);
      expect(container.querySelector("[data-timeline-animated-placeholder='true']")).toBeNull();
      expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();

      await act(async () => {
        button?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      });

      const image = container.querySelector<HTMLImageElement>("img");
      expect(image?.getAttribute("src")).toBe("data:image/webp;base64,V0VCUA==");
      expect(container.querySelector("[data-timeline-gif-badge='true']")).not.toBeNull();

      await act(async () => {
        button?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      });

      expect(container.querySelector("[data-timeline-canvas-poster='true']")).not.toBeNull();
      expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();
    } finally {
      if (originalGetContext) {
        Object.defineProperty(HTMLCanvasElement.prototype, "getContext", originalGetContext);
      } else {
        Reflect.deleteProperty(HTMLCanvasElement.prototype, "getContext");
      }
    }
  });

  it("keeps generated-poster failures paused until hover when autoplay is disabled", async () => {
    const posterImages = installMockPosterImages();

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "reaction.gif",
          autoplayGifs: false,
          url: "https://example.org/full.gif",
          externalPreviewData: "data:image/webp;base64,V0VCUA==",
          mimeType: "image/gif",
          isAnimated: true,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    await vi.waitFor(() => {
      expect(posterImages.length).toBeGreaterThan(0);
    });
    expect(container.querySelector<HTMLImageElement>("img")).toBeNull();

    await act(async () => {
      posterImages[0]?.onerror?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      posterImages[1]?.onerror?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLImageElement>("img")).toBeNull();
    expect(container.querySelector("[data-timeline-animated-placeholder='true']")).not.toBeNull();
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();

    const button = container.querySelector<HTMLButtonElement>("button");

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });

    const image = container.querySelector<HTMLImageElement>("img");
    expect(image?.getAttribute("src")).toBe("data:image/webp;base64,V0VCUA==");
    expect(container.querySelector("[data-timeline-gif-badge='true']")).not.toBeNull();

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });

    expect(container.querySelector<HTMLImageElement>("img")).toBeNull();
    expect(container.querySelector("[data-timeline-animated-placeholder='true']")).not.toBeNull();
    expect(container.querySelector("[data-timeline-gif-badge='true']")).toBeNull();
  });

  it("renders same-origin blob: and gif data: externalPreviewData while rejecting unsafe schemes and cross-origin blobs", async () => {
    const sameOriginBlob = window.location.origin === "null"
      ? "blob:null/550e8400-e29b-41d4-a716-446655440000"
      : `blob:${window.location.origin}/550e8400-e29b-41d4-a716-446655440000`;
    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "blob-reaction.gif",
          autoplayGifs: true,
          url: "https://example.org/full.gif",
          externalPreviewData: sameOriginBlob,
          mimeType: "image/gif",
          isAnimated: true,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(sameOriginBlob);

    await act(async () => {
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "gif-data.gif",
          autoplayGifs: true,
          url: "https://example.org/full.gif",
          externalPreviewData: "data:image/gif;base64,R0lGODlh",
          mimeType: "image/gif",
          isAnimated: true,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();
    expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe("data:image/gif;base64,R0lGODlh");

    const disallowedUrls = [
      "https://evil.example/full.gif",
      "http://evil.example/full.gif",
      "javascript:alert(1)",
      "data:image/svg+xml;base64,PHN2Zy8+",
      "blob:https://evil.example/550e8400-e29b-41d4-a716-446655440000",
    ];
    if (window.location.origin !== "null") {
      disallowedUrls.push("blob:null/550e8400-e29b-41d4-a716-446655440000");
    }
    for (const disallowed of disallowedUrls) {
      await act(async () => {
        root.render(
          createElement(ImageMessage, {
            clientId: "client-1",
            body: "blocked.gif",
            autoplayGifs: true,
            url: "https://example.org/full.gif",
            externalPreviewData: disallowed,
            mimeType: "image/gif",
            isAnimated: true,
            width: 320,
            height: 240,
            previewMedia: true,
          }),
        );
      });
      await flushPromises();
      expect(container.querySelector("img")).toBeNull();
    }
  });

  it("allows same-origin blob: URLs under the packaged tungstn-app://renderer origin", () => {
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, origin: "tungstn-app://renderer" },
    });
    try {
      expect(
        isAllowedSameOriginBlobUrl("blob:tungstn-app://renderer/550e8400-e29b-41d4-a716-446655440000"),
      ).toBe(true);
      expect(
        isAllowedSameOriginBlobUrl("blob:tungstn-app://evil/550e8400-e29b-41d4-a716-446655440000"),
      ).toBe(false);
      expect(
        isAllowedSameOriginBlobUrl("blob:tungstn-app://renderer@evil/550e8400-e29b-41d4-a716-446655440000"),
      ).toBe(false);
      expect(
        isAllowedSameOriginBlobUrl("blob:tungstn-app://renderer:8443/550e8400-e29b-41d4-a716-446655440000"),
      ).toBe(false);
      expect(
        isAllowedSameOriginBlobUrl("blob:https://evil.example/550e8400-e29b-41d4-a716-446655440000"),
      ).toBe(false);
      expect(
        isAllowedSameOriginBlobUrl("blob:null/550e8400-e29b-41d4-a716-446655440000"),
      ).toBe(false);
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("resets pointerFocusRef on right-click context menu so subsequent keyboard focus still activates animated preview", async () => {
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      root.render(
        createElement(ImageMessage, {
          clientId: "client-1",
          body: "reaction.gif",
          autoplayGifs: false,
          url: "mxc://example/full-gif-focus",
          thumbnailUrl: "mxc://example/static-poster-focus",
          mimeType: "image/gif",
          thumbnailMimeType: "image/jpeg",
          isAnimated: true,
          width: 320,
          height: 240,
          previewMedia: true,
        }),
      );
    });
    await flushPromises();

    const { image } = await vi.waitFor(() => {
      const rendered = requireRenderedImage(container);
      expectAccountMediaUrl(rendered.src, "mxc://example/static-poster-focus");
      return rendered;
    });
    const viewButton = container.querySelector<HTMLButtonElement>("button[aria-label='View image']")!;

    // Simulate right-click where pointerdown fires and opens contextmenu without pointerup/click on the frame.
    await act(async () => {
      viewButton.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }));
      viewButton.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        cancelable: true,
        clientX: 16,
        clientY: 16,
      }));
      await Promise.resolve();
    });
    const menu = await vi.waitFor(() => {
      const content = document.querySelector<HTMLElement>("[data-slot='context-menu-content']");
      expect(content).not.toBeNull();
      return content!;
    });

    // Dismiss the context menu and then move keyboard focus onto the image trigger.
    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(document.querySelector("[data-slot='context-menu-content']")).toBeNull();
    });

    await act(async () => {
      viewButton.focus();
      await Promise.resolve();
    });

    expectAccountMediaUrl(image.getAttribute("src"), "mxc://example/full-gif-focus");
    expect(container.querySelector("[data-timeline-gif-badge='true']")).not.toBeNull();
  });
});
