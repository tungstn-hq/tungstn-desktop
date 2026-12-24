// @vitest-environment happy-dom
import { createElement, StrictMode } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aliasCachedRemoteAnimatedImagePreview,
  approveRemoteAnimatedImageForSession,
  clearRemoteAnimatedImageCache,
  loadRemoteAnimatedImageForClient,
  MAX_CACHED_PREVIEWS,
} from "../model/remote-animated-image-cache";
import { useTrustedRemoteGifOriginsStore } from "../state/trusted-remote-gif-origins-store";
import {
  cleanupTextMessageElectronApi,
  cleanupTextMessageTestRoot,
  createTextMessageTestRoot,
  flushPromises,
  installResizeObserverMock,
  installTextMessageElectronApi,
  mockOpenExternal,
  mockFetchUrlPreview,
  mockLoadRemoteAnimatedImage,
  mockWriteClipboardImage,
  resetTextMessageRendererMocks,
  restoreResizeObserverMock,
  type ResizeObserverMockState,
  type TextMessageTestRoot,
} from "./text-message-test-harness";
import { EmoteMessage, TextMessage } from "./text-message";

describe("TextMessage", () => {
  let container: HTMLDivElement;
  let root: TextMessageTestRoot["root"];
  let testRoot: TextMessageTestRoot;
  let resizeObserverMock: ResizeObserverMockState;
  let blobCounter = 0;

  beforeEach(() => {
    blobCounter = 0;
    const blobPrefix = window.location.origin === "null"
      ? "blob:null/"
      : `blob:${window.location.origin}/`;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      blobCounter += 1;
      return `${blobPrefix}mock-gif-${blobCounter}`;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    testRoot = createTextMessageTestRoot();
    container = testRoot.container;
    root = testRoot.root;
    resetTextMessageRendererMocks();
    installTextMessageElectronApi();
    resizeObserverMock = installResizeObserverMock();
  });

  afterEach(async () => {
    await cleanupTextMessageTestRoot(testRoot);
    clearRemoteAnimatedImageCache();
    useTrustedRemoteGifOriginsStore.setState({ originsByAccount: {} });
    restoreResizeObserverMock(resizeObserverMock);
    cleanupTextMessageElectronApi();
    vi.restoreAllMocks();
  });

  it("keeps a remote image inert until previews are enabled and its origin is confirmed", async () => {
    const gifUrl = "https://media1.tenor.com/m/lyvlNz_Pu8sAAAAC/triangle-dancing.gif";
    const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

    mockLoadRemoteAnimatedImage.mockResolvedValue({
      ok: true,
      bytes: gifBytes,
      mimeType: "image/gif",
    });
    const render = (previewUrls: boolean) => act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$gif",
          body: gifUrl,
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });
    await render(false);
    await flushPromises();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
    expect(mockFetchUrlPreview).not.toHaveBeenCalled();

    await render(true);
    await flushPromises();
    expect(container.querySelector("img")).toBeNull();
    const buttons = Array.from(container.querySelectorAll("button"));
    const confirm = buttons[0];
    expect(confirm?.textContent).toContain("Load image from https://media1.tenor.com");
    expect(buttons.some((button) => button.textContent?.includes("Always allow"))).toBe(true);
    expect(mockFetchUrlPreview).not.toHaveBeenCalled();
    expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();
    await act(async () => confirm?.click());
    expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledExactlyOnceWith(gifUrl, {
      bypassNegativeCache: true,
    });

    let loadedBlobSrc = "";
    await vi.waitFor(() => {
      const src = container.querySelector<HTMLImageElement>("img")?.getAttribute("src") ?? "";
      expect(src).toMatch(/^blob:/);
      loadedBlobSrc = src;
    });

    const collapse = container.querySelector<HTMLButtonElement>("[data-image-collapse-action='true']");
    expect(collapse).not.toBeNull();

    await act(async () => {
      collapse?.click();
    });

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(container.textContent).toContain(gifUrl);
    expect(container.textContent).toContain("GIF");

    const expand = container.querySelector<HTMLButtonElement>("[data-image-expand-action='true']");
    expect(expand).not.toBeNull();

    await act(async () => {
      expand?.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(loadedBlobSrc);
    });
  });

  it("reveals a remote GIF in a single click when collapseImagesByDefault is true", async () => {
    const gifUrl = "https://gifdb.com/images/thumbnail/happy.gif";
    mockLoadRemoteAnimatedImage.mockResolvedValue({
      ok: true,
      bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
      mimeType: "image/gif",
    });

    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$single-click",
          body: gifUrl,
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: true,
          previewMedia: true,
          previewUrls: true,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const loadButton = container.querySelector<HTMLButtonElement>("button");
    expect(loadButton?.textContent).toContain("Load image from https://gifdb.com");
    await act(async () => loadButton?.click());

    await vi.waitFor(() => {
      expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toMatch(/^blob:/);
    });
    expect(container.querySelector("[data-image-collapsed='true']")).toBeNull();
  });

  it("trusts origin on Always allow, loads clicked message expanded, and auto-loads sibling chips from the same origin", async () => {
    const originalObserver = window.IntersectionObserver;
    const observed: Array<{ callback: IntersectionObserverCallback; target: Element }> = [];
    class FakeIntersectionObserver {
      private callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        observed.push({ callback: this.callback, target });
        this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    window.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;

    try {
      const urlA = "https://media1.tenor.com/a.gif";
      const urlB = "https://media1.tenor.com/b.gif";
      mockLoadRemoteAnimatedImage.mockResolvedValue({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      });

      await act(async () => {
        root.render(
          createElement(
            "div",
            null,
            createElement(TextMessage, {
              clientId: "client-1",
              roomId: "!room:example",
              eventId: "$a",
              body: urlA,
              formattedBody: null,
              format: null,
              autoplayGifs: true,
              collapseImagesByDefault: false,
              previewMedia: true,
              previewUrls: true,
              roomEmoticonMap: new Map(),
              mentionedUserIds: [],
              roomMention: false,
            }),
            createElement(TextMessage, {
              clientId: "client-1",
              roomId: "!room:example",
              eventId: "$b",
              body: urlB,
              formattedBody: null,
              format: null,
              autoplayGifs: true,
              collapseImagesByDefault: false,
              previewMedia: true,
              previewUrls: true,
              roomEmoticonMap: new Map(),
              mentionedUserIds: [],
              roomMention: false,
            }),
          ),
        );
      });

      expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();
      const alwaysAllow = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.getAttribute("aria-label") === "Always load images from https://media1.tenor.com",
      );
      expect(alwaysAllow).toBeDefined();

      await act(async () => {
        alwaysAllow?.click();
      });

      expect(
        useTrustedRemoteGifOriginsStore.getState().isOriginTrusted("client-1", "https://media1.tenor.com"),
      ).toBe(true);

      await vi.waitFor(() => {
        expect(container.querySelectorAll("img")).toHaveLength(2);
      });
      expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledWith(urlA, { bypassNegativeCache: true });
      expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledWith(urlB);
      expect(observed.length).toBeGreaterThanOrEqual(1);
    } finally {
      if (originalObserver) {
        window.IntersectionObserver = originalObserver;
      } else {
        delete (window as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver;
      }
    }
  });

  it("renders a shared cache hit immediately on mount with zero IPC calls and releases cleanly under StrictMode", async () => {
    const gifUrl = "https://gifdb.com/cached.gif";
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
    const seeded = await loadRemoteAnimatedImageForClient("client-1", gifUrl, {
      loader: async () => ({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/webp",
      }),
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    const cachedBlobUrl = seeded.handle.objectUrl;
    seeded.handle.release();

    await act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(TextMessage, {
            clientId: "client-1",
            roomId: "!room:example",
            eventId: "$cached",
            body: gifUrl,
            formattedBody: null,
            format: null,
            autoplayGifs: true,
            collapseImagesByDefault: false,
            previewMedia: true,
            previewUrls: true,
            roomEmoticonMap: new Map(),
            mentionedUserIds: [],
            roomMention: false,
          }),
        ),
      );
    });

    expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(cachedBlobUrl);

    // Evict from LRU while mounted: blob must stay alive until unmount.
    for (let index = 0; index < MAX_CACHED_PREVIEWS; index += 1) {
      const filler = await loadRemoteAnimatedImageForClient("client-1", `https://gifdb.com/fill-${index}.gif`, {
        loader: async () => ({
          ok: true,
          bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
          mimeType: "image/gif",
        }),
      });
      if (filler.ok) filler.handle.release();
    }
    expect(revokeSpy).not.toHaveBeenCalledWith(cachedBlobUrl);

    // Unmounting must drop refCount to 0 (proving StrictMode did not leak a refCount) and revoke.
    await act(async () => {
      root.render(null);
    });
    expect(revokeSpy).toHaveBeenCalledWith(cachedBlobUrl);
  });

  it("starts session-approved GIFs collapsed with zero IPC when collapseImagesByDefault is true, and auto-loads them expanded when false", async () => {
    const webpUrl = "https://media0.giphy.com/media/abc/giphy.webp";
    approveRemoteAnimatedImageForSession("client-1", webpUrl);
    mockLoadRemoteAnimatedImage.mockResolvedValue({
      ok: true,
      bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
      mimeType: "image/webp",
    });

    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$sent-collapsed",
          body: webpUrl,
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: true,
          previewMedia: true,
          previewUrls: true,
          autoLoadRemoteGifLinks: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });
    await flushPromises();

    // Honors collapseImagesByDefault from the first frame with zero flash and zero IPC.
    expect(container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();

    // Expanding loads and reveals the GIF in a single click.
    const expandButton = container.querySelector<HTMLButtonElement>("[data-image-expand-action='true']");
    await act(async () => {
      expandButton?.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toMatch(/^blob:/);
    });
    expect(container.querySelector("[data-image-collapsed='true']")).toBeNull();
    expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledExactlyOnceWith(webpUrl);

    // With collapseImagesByDefault: false, an uncached session-approved GIF still auto-loads expanded.
    mockLoadRemoteAnimatedImage.mockClear();
    const webpUrl2 = "https://media0.giphy.com/media/def/giphy.webp";
    approveRemoteAnimatedImageForSession("client-1", webpUrl2);
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$sent-expanded",
          body: webpUrl2,
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: true,
          autoLoadRemoteGifLinks: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toMatch(/^blob:/);
    });
    expect(container.querySelector("[data-image-collapsed='true']")).toBeNull();
    expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledExactlyOnceWith(webpUrl2);
  });

  it("lazy-loads via IntersectionObserver when autoLoadRemoteGifLinks is true and defers IPC when collapsed", async () => {
    const originalObserver = window.IntersectionObserver;
    const triggers: Array<() => void> = [];
    class DeferredIntersectionObserver {
      private callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        triggers.push(() => {
          this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        });
      }
      unobserve() {}
      disconnect() {}
    }
    window.IntersectionObserver = DeferredIntersectionObserver as unknown as typeof IntersectionObserver;

    try {
      const gifUrl = "https://cdn.example.org/lazy.gif";
      mockLoadRemoteAnimatedImage.mockResolvedValue({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      });

      // With collapseImagesByDefault: true -> renders collapsed chip first with zero IPC until clicked.
      await act(async () => {
        root.render(
          createElement(TextMessage, {
            clientId: "client-1",
            roomId: "!room:example",
            eventId: "$collapsed-auto",
            body: gifUrl,
            formattedBody: null,
            format: null,
            autoplayGifs: true,
            collapseImagesByDefault: true,
            previewMedia: true,
            previewUrls: true,
            autoLoadRemoteGifLinks: true,
            roomEmoticonMap: new Map(),
            mentionedUserIds: [],
            roomMention: false,
          }),
        );
      });
      await flushPromises();
      expect(container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
      expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();

      const expandButton = container.querySelector<HTMLButtonElement>("[data-image-expand-action='true']");
      await act(async () => {
        expandButton?.click();
      });
      await vi.waitFor(() => {
        expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toMatch(/^blob:/);
      });
      expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledExactlyOnceWith(gifUrl);

      // With collapseImagesByDefault: false -> waits for IntersectionObserver before calling IPC.
      mockLoadRemoteAnimatedImage.mockClear();
      const lazyUrl2 = "https://cdn.example.org/lazy-2.gif";
      await act(async () => {
        root.render(
          createElement(TextMessage, {
            clientId: "client-1",
            roomId: "!room:example",
            eventId: "$lazy-auto",
            body: lazyUrl2,
            formattedBody: null,
            format: null,
            autoplayGifs: true,
            collapseImagesByDefault: false,
            previewMedia: true,
            previewUrls: true,
            autoLoadRemoteGifLinks: true,
            roomEmoticonMap: new Map(),
            mentionedUserIds: [],
            roomMention: false,
          }),
        );
      });
      expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();
      expect(triggers).toHaveLength(1);

      await act(async () => {
        triggers[0]?.();
      });
      await vi.waitFor(() => {
        expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toMatch(/^blob:/);
      });
      expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledExactlyOnceWith(lazyUrl2);
    } finally {
      if (originalObserver) {
        window.IntersectionObserver = originalObserver;
      } else {
        delete (window as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver;
      }
    }
  });

  it("shows Retry with a static reason hint on failure and bypasses negative cache when clicked", async () => {
    const originalObserver = window.IntersectionObserver;
    delete (window as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver;

    try {
      const gifUrl = "https://cdn.example.org/huge.gif";
      mockLoadRemoteAnimatedImage
        .mockResolvedValueOnce({ ok: false, reason: "too_large", retryable: false })
        .mockResolvedValueOnce({
          ok: true,
          bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
          mimeType: "image/gif",
        });

      await act(async () => {
        root.render(
          createElement(TextMessage, {
            clientId: "client-1",
            roomId: "!room:example",
            eventId: "$fail",
            body: gifUrl,
            formattedBody: null,
            format: null,
            autoplayGifs: true,
            collapseImagesByDefault: false,
            previewMedia: true,
            previewUrls: true,
            autoLoadRemoteGifLinks: true,
            roomEmoticonMap: new Map(),
            mentionedUserIds: [],
            roomMention: false,
          }),
        );
      });

      await vi.waitFor(() => {
        expect(container.textContent).toContain("Retry");
        expect(container.textContent).toContain("Load image from https://cdn.example.org");
        expect(container.querySelector("[data-remote-image-error-hint='true']")?.textContent).toBe("Image too large");
      });

      const retryButton = container.querySelector<HTMLButtonElement>("button");
      await act(async () => {
        retryButton?.click();
      });

      await vi.waitFor(() => {
        expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toMatch(/^blob:/);
      });
      expect(mockLoadRemoteAnimatedImage).toHaveBeenNthCalledWith(2, gifUrl, {
        bypassNegativeCache: true,
      });
    } finally {
      if (originalObserver) {
        window.IntersectionObserver = originalObserver;
      }
    }
  });

  it("falls back to plain text when formatted HTML has no renderable content", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$empty-formatted-list",
          body: "8)",
          formattedBody: "<ol start=\"8\">\n<li></li>\n</ol>\n",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    expect(container.textContent).toBe("8)");
    expect(container.querySelector("ol")).toBeNull();
    expect(container.querySelector("p")?.textContent).toBe("8)");
  });

  it("linkifies plain text bare URLs and opens generated anchors through the external URL handler", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$plain-linkified-url",
          body: "read https://example.org/path",
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const anchor = container.querySelector<HTMLAnchorElement>("a[data-linkified='true']");
    expect(anchor?.getAttribute("href")).toBe("https://example.org/path");

    await act(async () => {
      anchor?.click();
    });

    expect(mockOpenExternal).toHaveBeenCalledWith("https://example.org/path");
  });

  it("linkifies formatted bare URLs without changing existing anchors or code text", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$formatted-linkified-url",
          body: "docs https://example.org code https://code.example",
          formattedBody: '<p>docs https://example.org</p><a href="https://linked.example">linked</a><code>https://code.example</code>',
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const anchors = Array.from(container.querySelectorAll<HTMLAnchorElement>("a"));
    expect(anchors.map((anchor) => anchor.getAttribute("href"))).toEqual([
      "https://example.org",
      "https://linked.example",
    ]);
    expect(container.querySelector("code")?.textContent).toBe("https://code.example");
  });

  it("falls back to plain text when formatted HTML is the same unescaped angle-bracket body", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$literal-angle-text",
          body: "Haha <insert joke here>",
          formattedBody: "Haha <insert joke here>",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    expect(container.textContent).toBe("Haha <insert joke here>");
    expect(container.querySelector(".rich-text")).toBeNull();
    expect(container.querySelector("p")?.textContent).toBe("Haha <insert joke here>");
  });

  it("keeps valid formatted HTML when the plain body is a real fallback", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$valid-formatted-html",
          body: "Haha bold",
          formattedBody: "Haha <strong>bold</strong>",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    expect(container.textContent).toBe("Haha bold");
    expect(container.querySelector(".rich-text")).not.toBeNull();
    expect(container.querySelector("strong")?.textContent).toBe("bold");
  });

  it("renders formatted unordered lists as rich list markup", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$formatted-list",
          body: "- Space banner crop tool\n- Recovery key setup",
          formattedBody: "<ul><li>Space banner crop tool</li><li>Recovery key setup</li></ul>",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const richText = container.querySelector(".rich-text");
    const items = Array.from(container.querySelectorAll("ul > li"));
    expect(richText).not.toBeNull();
    expect(items.map((item) => item.textContent)).toEqual([
      "Space banner crop tool",
      "Recovery key setup",
    ]);
  });

  it("renders formatted fenced code blocks as rich code blocks", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$fenced-code",
          body: "```md\n# Title\n```",
          formattedBody: "<pre><code class=\"language-md\"># Title</code></pre>",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const pre = container.querySelector("pre");
    const code = container.querySelector("pre > code");
    const content = container.querySelector(".mx-code-block-content");
    const inner = content?.firstElementChild;
    expect(pre).not.toBeNull();
    expect(code?.textContent).toBe("# Title");
    expect(code?.className).toContain("hljs");
    expect(pre?.className).toContain("whitespace-pre-wrap");
    expect(pre?.className).toContain("wrap-anywhere");
    expect(pre?.className).not.toContain("overflow-hidden");
    expect(content?.className).not.toContain("overflow-x-auto");
    expect(inner?.className).toContain("w-full");
    expect(inner?.className).not.toContain("w-max");
  });

  it("keeps literal angle-bracket text when formatted HTML also has inline code and custom emoji", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$mixed-literal-angle-text",
          body: "hoi wat is dit <test test test> `<test>` testje emoji :tungstn: stom stom `MARKDOWN HUEHUEH`",
          formattedBody: "hoi wat is dit <test test test> <code>&lt;test&gt;</code> testje emoji <img data-mx-emoticon=\"true\" src=\"mxc://matrix.example.org/tungstn\" alt=\":tungstn:\" title=\":tungstn:\"> stom stom <code>MARKDOWN HUEHUEH</code>",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    expect(container.textContent).toContain("<test test test>");
    const codes = Array.from(container.querySelectorAll("code"));
    expect(codes.map((code) => code.textContent)).toEqual(["<test>", "MARKDOWN HUEHUEH"]);
    expect(container.querySelector("img[data-mx-emoticon]")).not.toBeNull();
  });

  it("does not confuse literal html-looking text with generated inline code tags", async () => {
    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$literal-code-tag-plus-code-span",
          body: "plain <code> `x`",
          formattedBody: "plain &lt;code&gt; <code>x</code>",
          format: "org.matrix.custom.html",
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    expect(container.textContent).toContain("plain <code>");
    expect(container.querySelector("code")?.textContent).toBe("x");
  });

  it("starts an aliased cached preview collapsed when collapseImagesByDefault is true, reveals preview on expand with zero IPC, and upgrades on Load full image", async () => {
    const previewUrl = "https://matrix.tungstn.io/gif-search/media/1.sig/tok.gif";
    const fullUrl = "https://i.pinimg.com/originals/sent.gif";
    const seeded = await loadRemoteAnimatedImageForClient("client-1", previewUrl, {
      loader: async () => ({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      }),
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    const previewBlobUrl = seeded.handle.objectUrl;
    expect(aliasCachedRemoteAnimatedImagePreview("client-1", previewUrl, fullUrl)).toBe(true);
    seeded.handle.release();

    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$aliased-1",
          body: fullUrl,
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: true,
          previewMedia: true,
          previewUrls: true,
          autoLoadRemoteGifLinks: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    // Starts collapsed immediately with zero IPC and hides the alias bar while collapsed.
    expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();
    expect(container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-remote-image-preview-alias-bar='true']")).toBeNull();

    // Expanding reveals the cached preview and alias bar with zero IPC.
    const expandButton = container.querySelector<HTMLButtonElement>("[data-image-expand-action='true']");
    await act(async () => {
      expandButton?.click();
    });

    expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();
    expect(container.querySelector("[data-image-collapsed='true']")).toBeNull();
    expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(previewBlobUrl);
    const aliasBar = container.querySelector("[data-remote-image-preview-alias-bar='true']");
    expect(aliasBar?.textContent).toContain("Cached preview");
    expect(aliasBar?.textContent).toContain("Load full image");
    expect(aliasBar?.textContent).toContain("Always allow");

    // Failed upgrade keeps the cached preview visible and shows Retry + hint.
    mockLoadRemoteAnimatedImage.mockResolvedValueOnce({
      ok: false,
      reason: "timeout",
      retryable: true,
    });
    const loadFullBtn = Array.from(aliasBar?.querySelectorAll<HTMLButtonElement>("button") ?? [])
      .find((button) => button.textContent?.includes("Load full image"));
    await act(async () => {
      loadFullBtn?.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-remote-image-error-hint='true']")?.textContent).toContain("Unavailable");
    });
    expect(container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(previewBlobUrl);
    expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledWith(fullUrl, { bypassNegativeCache: true });

    // Succeeding on Retry replaces the preview with full-res and removes the bar without trusting origin.
    mockLoadRemoteAnimatedImage.mockResolvedValueOnce({
      ok: true,
      bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x09]),
      mimeType: "image/gif",
    });
    const retryFullBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-remote-image-preview-alias-bar='true'] button"))
      .find((button) => button.textContent?.includes("Load full image"));
    await act(async () => {
      retryFullBtn?.click();
    });
    await vi.waitFor(() => {
      expect(container.querySelector("[data-remote-image-preview-alias-bar='true']")).toBeNull();
    });
    const upgradedSrc = container.querySelector<HTMLImageElement>("img")?.getAttribute("src");
    expect(upgradedSrc).toMatch(/^blob:/);
    expect(upgradedSrc).not.toBe(previewBlobUrl);
    expect(useTrustedRemoteGifOriginsStore.getState().isOriginTrusted("client-1", "https://i.pinimg.com")).toBe(false);
  });

  it("defers auto-upgrade of an aliased preview while collapsed and stays expanded after upgrading on expand", async () => {
    const previewUrl = "https://matrix.tungstn.io/gif-search/media/2.sig/tok.gif";
    const fullUrl = "https://media1.tenor.com/m/abc/full.gif";
    const seeded = await loadRemoteAnimatedImageForClient("client-1", previewUrl, {
      loader: async () => ({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      }),
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    const previewBlobUrl = seeded.handle.objectUrl;
    expect(aliasCachedRemoteAnimatedImagePreview("client-1", previewUrl, fullUrl)).toBe(true);
    seeded.handle.release();

    mockLoadRemoteAnimatedImage.mockResolvedValueOnce({
      ok: true,
      bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01]),
      mimeType: "image/gif",
    });

    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$aliased-auto",
          body: fullUrl,
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: true,
          previewMedia: true,
          previewUrls: true,
          autoLoadRemoteGifLinks: true,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });
    await flushPromises();

    // Must start collapsed with zero flash and zero eager full-res IPC while collapsed.
    expect(container.querySelector("[data-image-collapsed='true']")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-remote-image-preview-alias-bar='true']")).toBeNull();
    expect(mockLoadRemoteAnimatedImage).not.toHaveBeenCalled();

    // Clicking Expand triggers auto-upgrade and keeps the upgraded full-res GIF expanded (no re-collapse).
    const expandButton = container.querySelector<HTMLButtonElement>("[data-image-expand-action='true']");
    await act(async () => {
      expandButton?.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-remote-image-preview-alias-bar='true']")).toBeNull();
      const src = container.querySelector<HTMLImageElement>("img")?.getAttribute("src");
      expect(src).toMatch(/^blob:/);
      expect(src).not.toBe(previewBlobUrl);
    });
    expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledExactlyOnceWith(fullUrl);
    expect(container.querySelector("[data-image-collapsed='true']")).toBeNull();

    // With collapseImagesByDefault: false, an aliased preview auto-upgrades immediately while expanded.
    mockLoadRemoteAnimatedImage.mockClear();
    const previewUrl2 = "https://matrix.tungstn.io/gif-search/media/2b.sig/tok.gif";
    const fullUrl2 = "https://media1.tenor.com/m/def/full.gif";
    const seeded2 = await loadRemoteAnimatedImageForClient("client-1", previewUrl2, {
      loader: async () => ({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      }),
    });
    expect(seeded2.ok).toBe(true);
    if (!seeded2.ok) return;
    const previewBlobUrl2 = seeded2.handle.objectUrl;
    expect(aliasCachedRemoteAnimatedImagePreview("client-1", previewUrl2, fullUrl2)).toBe(true);
    seeded2.handle.release();

    mockLoadRemoteAnimatedImage.mockResolvedValueOnce({
      ok: true,
      bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02]),
      mimeType: "image/gif",
    });

    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$aliased-auto-expanded",
          body: fullUrl2,
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: true,
          autoLoadRemoteGifLinks: true,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-remote-image-preview-alias-bar='true']")).toBeNull();
      const src = container.querySelector<HTMLImageElement>("img")?.getAttribute("src");
      expect(src).toMatch(/^blob:/);
      expect(src).not.toBe(previewBlobUrl2);
    });
    expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledExactlyOnceWith(fullUrl2);
    expect(container.querySelector("[data-image-collapsed='true']")).toBeNull();
  });

  it("auto-loads timeline GIFs matching a trusted subdomain wildcard without matching suffix spoofs", async () => {
    const originalObserver = window.IntersectionObserver;
    delete (window as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver;
    try {
      useTrustedRemoteGifOriginsStore.getState().trustOrigin("client-1", "https://*.tenor.com");
      mockLoadRemoteAnimatedImage.mockResolvedValue({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      });

      const allowedUrl = "https://c.tenor.com/m/abc/wave.gif";
      const spoofUrl = "https://eviltenor.com/m/abc/wave.gif";

      await act(async () => {
        root.render(
          createElement(
            "div",
            null,
            createElement(TextMessage, {
              clientId: "client-1",
              roomId: "!room:example",
              eventId: "$wild-ok",
              body: allowedUrl,
              formattedBody: null,
              format: null,
              autoplayGifs: true,
              collapseImagesByDefault: false,
              previewMedia: true,
              previewUrls: true,
              autoLoadRemoteGifLinks: false,
              roomEmoticonMap: new Map(),
              mentionedUserIds: [],
              roomMention: false,
            }),
            createElement(TextMessage, {
              clientId: "client-1",
              roomId: "!room:example",
              eventId: "$wild-spoof",
              body: spoofUrl,
              formattedBody: null,
              format: null,
              autoplayGifs: true,
              collapseImagesByDefault: false,
              previewMedia: true,
              previewUrls: true,
              autoLoadRemoteGifLinks: false,
              roomEmoticonMap: new Map(),
              mentionedUserIds: [],
              roomMention: false,
            }),
          ),
        );
      });

      await vi.waitFor(() => {
        expect(container.querySelectorAll("img")).toHaveLength(1);
      });
      expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledExactlyOnceWith(allowedUrl);
      expect(container.textContent).toContain("Load image from https://eviltenor.com");
    } finally {
      if (originalObserver) {
        window.IntersectionObserver = originalObserver;
      }
    }
  });

  it("loads and copies the original remote image rather than a cached preview alias", async () => {
    const previewUrl = "https://matrix.tungstn.io/gif-search/media/3.sig/tok.gif";
    const fullUrl = "https://i.pinimg.com/originals/copy-target.gif";
    const previewBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01]);
    const fullBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x77, 0x88, 0x99]);

    const seeded = await loadRemoteAnimatedImageForClient("client-1", previewUrl, {
      loader: async () => ({
        ok: true,
        bytes: previewBytes,
        mimeType: "image/gif",
      }),
    });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    expect(aliasCachedRemoteAnimatedImagePreview("client-1", previewUrl, fullUrl)).toBe(true);
    seeded.handle.release();

    mockLoadRemoteAnimatedImage.mockResolvedValueOnce({
      ok: true,
      bytes: fullBytes,
      mimeType: "image/gif",
    });

    await act(async () => {
      root.render(
        createElement(TextMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$aliased-copy",
          body: fullUrl,
          formattedBody: null,
          format: null,
          autoplayGifs: true,
          collapseImagesByDefault: false,
          previewMedia: true,
          previewUrls: true,
          autoLoadRemoteGifLinks: false,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const copyButton = container.querySelector<HTMLButtonElement>("[data-image-copy-action='true']");
    expect(copyButton).not.toBeNull();
    await act(async () => {
      copyButton?.click();
    });

    await vi.waitFor(() => {
      expect(mockWriteClipboardImage).toHaveBeenCalledTimes(1);
    });
    expect(mockLoadRemoteAnimatedImage).toHaveBeenCalledWith(fullUrl, { bypassNegativeCache: true });
    const copiedBytes = mockWriteClipboardImage.mock.calls[0]?.[0] as Uint8Array;
    expect(Array.from(copiedBytes)).toEqual(Array.from(fullBytes));
  });

  it("renders EmoteMessage plain text with a single space and rich text inline", async () => {
    await act(async () => {
      root.render(
        createElement(EmoteMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$emote-plain",
          senderName: "Alice",
          body: "waves",
          formattedBody: null,
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    expect(container.querySelector("p")?.textContent).toBe("Alice waves");

    await act(async () => {
      root.render(
        createElement(EmoteMessage, {
          clientId: "client-1",
          roomId: "!room:example",
          eventId: "$emote-rich",
          senderName: "Alice",
          body: "waves happily",
          formattedBody: "waves <strong>happily</strong>",
          roomEmoticonMap: new Map(),
          mentionedUserIds: [],
          roomMention: false,
        }),
      );
    });

    const richWrapper = container.querySelector(".rich-text");
    expect(richWrapper?.textContent).toBe("Alice waves happily");
    expect(container.querySelector("strong")?.textContent).toBe("happily");
    expect(richWrapper?.querySelector(".inline")?.className).toContain("[&_p:first-child]:inline");
  });

});
