// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClientStore } from "@/stores/client-store";
import { useTrustedRemoteGifOriginsStore } from "../../state/trusted-remote-gif-origins-store";
import { CompactGifPicker, GifPicker, type GifSearchResult } from "./gif-picker";
import {
  clearRemoteAnimatedImageProxy,
  deferred,
  stubGifSearch,
  stubRemoteAnimatedImageProxy,
  tenorResult,
  typeInto,
} from "./gif-picker-test-utils";
import { clearGifCategoryCache } from "./gif-picker-search";
import { clearProxiedGifPreviewCacheForTest } from "./use-proxied-gif-preview";
import type {
  AuthenticatedGifSearchResponse,
  GifSearchEndpointKind,
} from "@/core/types";

const fetchGifSearchMock = vi.hoisted(() => vi.fn());

vi.mock("@/core/bridge/media", () => ({
  fetchGifSearch: fetchGifSearchMock,
}));

vi.mock("@virtuoso.dev/masonry", () => ({
  VirtuosoMasonry: ({ data, context, ItemContent }: {
    data: unknown[];
    context: { onSelect: (gif: GifSearchResult) => Promise<void> };
    ItemContent: React.ComponentType<{ data?: unknown; context: { onSelect: (gif: GifSearchResult) => Promise<void> } }>;
  }) => createElement(
    "div",
    { "data-testid": "virtuoso-scroller" },
    ...data.map((item, index) => createElement(
      "div",
      { key: typeof item === "object" && item && "fullResUrl" in item ? String(item.fullResUrl) : index },
      createElement(ItemContent, { data: item, context }),
    )),
  ),
}));

describe("GifPicker", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearGifCategoryCache();
    clearProxiedGifPreviewCacheForTest();
    fetchGifSearchMock.mockReset();
    useClientStore.setState({ activeClientId: "alice@example.org" });
    useTrustedRemoteGifOriginsStore.setState({ originsByAccount: {} });
    stubRemoteAnimatedImageProxy();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearRemoteAnimatedImageProxy();
    clearGifCategoryCache();
    clearProxiedGifPreviewCacheForTest();
    useTrustedRemoteGifOriginsStore.setState({ originsByAccount: {} });
    useClientStore.setState({ activeClientId: null });
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("defaults to GIF and shows sticker-only custom media on the stickers tab", async () => {
    const onSelect = vi.fn().mockResolvedValue(undefined);
    const customResults: GifSearchResult[] = [
      {
        id: "sticker:wave",
        title: "Wave Sticker",
        previewUrl: "https://example.org/wave.webp",
        fullResUrl: "https://example.org/wave.webp",
        width: 96,
        height: 96,
        mimeType: "image/webp",
      },
    ];

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: false,
        customSearchUrl: null,
        customResults,
        onSelect,
      }));
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Search for a GIF to send its URL into the room.");
    });

    expect(container.textContent).toContain("GIF");
    expect(container.textContent).toContain("STICKERS");
    expect(container.textContent).toContain("Search for a GIF to send its URL into the room.");
    expect(container.textContent).not.toContain("Wave Sticker");

    const stickersButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "STICKERS");
    expect(stickersButton).toBeTruthy();

    await act(async () => {
      stickersButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Wave Sticker");
    });

    expect(container.textContent).toContain("Wave Sticker");
    const input = container.querySelector("input");
    expect(input?.getAttribute("placeholder")).toBe("Search stickers");
  });

  it("shows room and global custom media together on the stickers tab", async () => {
    const onSelect = vi.fn().mockResolvedValue(undefined);
    const customResults: GifSearchResult[] = [
      {
        id: "room:wave",
        title: "Room Wave",
        previewUrl: "https://example.org/room-wave.webp",
        fullResUrl: "https://example.org/room-wave.webp",
        width: 96,
        height: 96,
        mimeType: "image/webp",
      },
      {
        id: "global:party",
        title: "Global Party",
        previewUrl: "https://example.org/global-party.webp",
        fullResUrl: "https://example.org/global-party.webp",
        width: 96,
        height: 96,
        mimeType: "image/webp",
      },
    ];

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: false,
        customSearchUrl: null,
        customResults,
        onSelect,
      }));
    });

    const stickersButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "STICKERS");

    await act(async () => {
      stickersButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Room Wave");
    });

    expect(container.textContent).toContain("Room Wave");
    expect(container.textContent).toContain("Global Party");
  });

  it("resets the masonry scroll position when a new GIF search starts", async () => {
    vi.useFakeTimers();
    const onSelect = vi.fn().mockResolvedValue(undefined);
    stubGifSearch(fetchGifSearchMock);

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test",
        customResults: [],
        onSelect,
      }));
    });

    const input = container.querySelector("input");
    expect(input).not.toBeNull();

    await typeInto(input!, "goku");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      const img = container.querySelector<HTMLImageElement>('img[data-gif-preview-url="https://tenor.test/goku-preview.gif"]');
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toMatch(/^blob:/);
    });

    const scroller = container.querySelector<HTMLDivElement>('[data-testid="virtuoso-scroller"]');
    expect(scroller).not.toBeNull();
    scroller!.scrollTop = 240;

    await typeInto(input!, "vegeta");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(scroller!.scrollTop).toBe(0);
    await vi.waitFor(() => {
      const img = container.querySelector<HTMLImageElement>('img[data-gif-preview-url="https://tenor.test/vegeta-preview.gif"]');
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toMatch(/^blob:/);
    });
  });

  it("clears pagination skeletons when the query changes during load more", async () => {
    vi.useFakeTimers();
    const onSelect = vi.fn().mockResolvedValue(undefined);
    const pagination = deferred<{ results: unknown[]; next: string | null }>();
    fetchGifSearchMock.mockImplementation(async (
      _clientId: string | null,
      _expectedBaseUrl: string,
      endpoint: GifSearchEndpointKind,
    ): Promise<AuthenticatedGifSearchResponse> => {
      if (endpoint.kind === "categories") {
        return { outcome: "response", status: 200, authMode: "none", body: JSON.stringify({ tags: [] }) };
      }
      if (endpoint.pos) {
        const payload = await pagination.promise;
        return { outcome: "response", status: 200, authMode: "none", body: JSON.stringify(payload) };
      }
      return {
        outcome: "response",
        status: 200,
        authMode: "none",
        body: JSON.stringify({
          next: endpoint.query === "goku" ? "2" : null,
          results: [tenorResult(endpoint.query)],
        }),
      };
    });

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test",
        customResults: [],
        onSelect,
      }));
    });

    const input = container.querySelector("input");
    expect(input).not.toBeNull();

    await typeInto(input!, "goku");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      expect(container.querySelector('img[data-gif-preview-url="https://tenor.test/goku-preview.gif"]')).not.toBeNull();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      expect(fetchGifSearchMock).toHaveBeenCalledWith(
        "alice@example.org",
        "https://tenor.test",
        { kind: "search", query: "goku", limit: 24, pos: "2" },
      );
      expect(container.querySelector("[data-gif-loading-skeleton='true']")).not.toBeNull();
    });
    expect(container.querySelector("svg.animate-spin")).toBeNull();

    await typeInto(input!, "vegeta");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      expect(container.querySelector('img[data-gif-preview-url="https://tenor.test/vegeta-preview.gif"]')).not.toBeNull();
    });
    expect(container.querySelector("[data-gif-loading-skeleton='true']")).toBeNull();
    expect(container.querySelector("svg.animate-spin")).toBeNull();

    await act(async () => {
      pagination.resolve({
        next: null,
        results: [tenorResult("goku-page-2")],
      });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(container.querySelector("[data-gif-loading-skeleton='true']")).toBeNull();
    expect(container.querySelector("svg.animate-spin")).toBeNull();
    expect(container.querySelector('img[data-gif-preview-url="https://tenor.test/goku-page-2-preview.gif"]')).toBeNull();
  });

  it("resets the compact GIF result strip when the slash-command query changes", async () => {
    vi.useFakeTimers();
    const onSelect = vi.fn().mockResolvedValue(undefined);
    stubGifSearch(fetchGifSearchMock);

    await act(async () => {
      root.render(createElement(CompactGifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test",
        customResults: [],
        query: "goku",
        onSelect,
      }));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-composer-compact-gif-option]")).not.toBeNull();
    });

    const strip = container.querySelector("[data-composer-compact-gif-option]")?.parentElement as HTMLDivElement | null;
    expect(strip).not.toBeNull();
    strip!.scrollLeft = 180;

    await act(async () => {
      root.render(createElement(CompactGifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test",
        customResults: [],
        query: "vegeta",
        onSelect,
      }));
    });

    expect(strip!.scrollLeft).toBe(0);
  });

  it("maps vertical wheel input to horizontal scrolling in the compact GIF strip", async () => {
    vi.useFakeTimers();
    const onSelect = vi.fn().mockResolvedValue(undefined);
    stubGifSearch(fetchGifSearchMock);

    await act(async () => {
      root.render(createElement(CompactGifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test",
        customResults: [],
        query: "goku",
        onSelect,
      }));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-composer-compact-gif-option]")).not.toBeNull();
    });

    const strip = container.querySelector("[data-composer-compact-gif-option]")?.parentElement as HTMLDivElement | null;
    expect(strip).not.toBeNull();
    Object.defineProperty(strip!, "clientWidth", { configurable: true, value: 300 });
    Object.defineProperty(strip!, "scrollWidth", { configurable: true, value: 700 });
    strip!.scrollLeft = 0;

    const wheel = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: 120,
    });

    await act(async () => {
      strip!.dispatchEvent(wheel);
    });

    expect(wheel.defaultPrevented).toBe(true);
    expect(strip!.scrollLeft).toBe(120);
  });

  it("proxies remote GIF previews via loadRemoteAnimatedImage, keeps sticker protocol URLs direct, and hides failed proxies", async () => {
    vi.useFakeTimers();
    const proxyMock = stubRemoteAnimatedImageProxy(async (url) => {
      if (url.includes("broken")) return { ok: false, reason: "blocked_host", retryable: false };
      return {
        ok: true,
        bytes: new TextEncoder().encode(`GIF89a:${url}`),
        mimeType: "image/gif",
      };
    });
    fetchGifSearchMock.mockResolvedValue({
      outcome: "response",
      status: 200,
      authMode: "none",
      body: JSON.stringify({
        next: null,
        results: [tenorResult("ok"), tenorResult("broken")],
      }),
    });
    const customResults: GifSearchResult[] = [
      {
        id: "sticker:local",
        title: "Local Cats Sticker",
        previewUrl: "tungstn-media-playback://emoji?clientId=alice&roomId=r&sha256=abc",
        fullResUrl: "mxc://example.org/local",
        width: 96,
        height: 96,
        mimeType: "image/webp",
      },
    ];

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test",
        customResults,
        onSelect: vi.fn().mockResolvedValue(undefined),
      }));
    });

    const input = container.querySelector("input");
    await typeInto(input!, "cats");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      const okImg = container.querySelector<HTMLImageElement>('img[data-gif-preview-url="https://tenor.test/ok-preview.gif"]');
      expect(okImg).not.toBeNull();
      expect(okImg?.getAttribute("src")).toMatch(/^blob:/);
      expect(container.querySelector('img[data-gif-preview-url="https://tenor.test/broken-preview.gif"]')).toBeNull();
    });
    // No banner appears when previews match the configured search endpoint origin.
    expect(container.querySelector("[data-gif-untrusted-banner='true']")).toBeNull();
    // Hover overlay displays the real destination upstream hostname for remote GIFs.
    expect(container.querySelector('[data-gif-destination-host="gif.test"]')?.textContent).toBe("gif.test");
    // Ensure no <img> ever receives a direct https:// src that rendererCsp blocks.
    for (const img of Array.from(container.querySelectorAll("img"))) {
      expect(img.getAttribute("src")).not.toMatch(/^https?:/i);
    }
    expect(proxyMock).toHaveBeenCalledWith("https://tenor.test/ok-preview.gif");
    expect(proxyMock).toHaveBeenCalledWith("https://tenor.test/broken-preview.gif");

    proxyMock.mockClear();
    const stickersButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "STICKERS");
    await act(async () => {
      stickersButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await vi.waitFor(() => {
      const stickerImg = container.querySelector<HTMLImageElement>('img[data-gif-preview-url^="tungstn-media-playback://"]');
      expect(stickerImg?.getAttribute("src")).toBe("tungstn-media-playback://emoji?clientId=alice&roomId=r&sha256=abc");
    });
    expect(container.querySelector("[data-gif-destination-host]")).toBeNull();
    expect(proxyMock).not.toHaveBeenCalled();
  });

  it("blocks untrusted cross-origin picker previews until loaded once or allowed as a trusted origin", async () => {
    vi.useFakeTimers();
    const proxyMock = stubRemoteAnimatedImageProxy();
    useTrustedRemoteGifOriginsStore.setState({
      originsByAccount: {
        "alice@example.org": ["https://trusted.example"],
      },
    });
    fetchGifSearchMock.mockResolvedValue({
      outcome: "response",
      status: 200,
      authMode: "none",
      body: JSON.stringify({
        next: null,
        results: [
          tenorResult("proxied", "https://tenor.test", "https://i.pinimg.com"),
          tenorResult("pretrusted", "https://trusted.example", "https://trusted.example"),
          tenorResult("pin-1", "https://i.pinimg.com", "https://i.pinimg.com"),
          tenorResult("pin-2", "https://i.pinimg.com", "https://i.pinimg.com"),
          tenorResult("blog", "https://random-blog.example", "https://random-blog.example"),
        ],
      }),
    });

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test/gif-search",
        customResults: [],
        onSelect: vi.fn().mockResolvedValue(undefined),
      }));
    });

    const input = container.querySelector("input");
    await typeInto(input!, "goku");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      expect(container.querySelector('img[data-gif-preview-url="https://tenor.test/proxied-preview.gif"]')).not.toBeNull();
      expect(container.querySelector('img[data-gif-preview-url="https://trusted.example/pretrusted-preview.gif"]')).not.toBeNull();
    });

    // Cross-origin untrusted tiles MUST NOT trigger IPC calls automatically.
    expect(proxyMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('img[data-gif-preview-url^="https://i.pinimg.com/"]')).toBeNull();
    expect(container.querySelector('img[data-gif-preview-url^="https://random-blog.example/"]')).toBeNull();

    const banner = container.querySelector("[data-gif-untrusted-banner='true']");
    expect(banner?.textContent).toContain("i.pinimg.com");
    expect(banner?.textContent).toContain("(2)");
    expect(banner?.textContent).toContain("random-blog.example");
    expect(banner?.textContent).toContain("(1)");

    // Clicking "Load preview" on random-blog loads only that tile without trusting the origin.
    const blogCard = container.querySelector('[data-gif-untrusted-origin="https://random-blog.example"]');
    const loadOnceButton = Array.from(blogCard?.querySelectorAll("button") ?? [])
      .find((button) => button.textContent?.includes("Load preview"));
    await act(async () => {
      loadOnceButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(container.querySelector('img[data-gif-preview-url="https://random-blog.example/blog-preview.gif"]')).not.toBeNull();
    });
    expect(useTrustedRemoteGifOriginsStore.getState().isOriginTrusted("alice@example.org", "https://random-blog.example")).toBe(false);

    // Clicking the banner allow button for i.pinimg.com persists trust and loads both sibling tiles.
    const allowPinButton = banner?.querySelector('button[aria-label="Always load images from https://i.pinimg.com"]');
    await act(async () => {
      allowPinButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(container.querySelector('img[data-gif-preview-url="https://i.pinimg.com/pin-1-preview.gif"]')).not.toBeNull();
      expect(container.querySelector('img[data-gif-preview-url="https://i.pinimg.com/pin-2-preview.gif"]')).not.toBeNull();
    });
    expect(useTrustedRemoteGifOriginsStore.getState().isOriginTrusted("alice@example.org", "https://i.pinimg.com")).toBe(true);
    expect(container.querySelector("[data-gif-untrusted-banner='true']")).toBeNull();
  });

  it("blocks untrusted cross-origin previews in CompactGifPicker until clicked", async () => {
    vi.useFakeTimers();
    const proxyMock = stubRemoteAnimatedImageProxy();
    fetchGifSearchMock.mockResolvedValue({
      outcome: "response",
      status: 200,
      authMode: "none",
      body: JSON.stringify({
        next: null,
        results: [tenorResult("ext", "https://untrusted.example", "https://untrusted.example")],
      }),
    });

    await act(async () => {
      root.render(createElement(CompactGifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test/gif-search",
        customResults: [],
        query: "wave",
        onSelect: vi.fn().mockResolvedValue(undefined),
      }));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-gif-untrusted-origin="https://untrusted.example"]')).not.toBeNull();
    });
    expect(proxyMock).not.toHaveBeenCalled();

    const loadButton = Array.from(container.querySelectorAll('[data-gif-untrusted-origin="https://untrusted.example"] button'))
      .find((button) => button.textContent?.trim() === "Load");
    await act(async () => {
      loadButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(container.querySelector('img[data-gif-preview-url="https://untrusted.example/ext-preview.gif"]')).not.toBeNull();
    });
    expect(proxyMock).toHaveBeenCalledTimes(1);
    expect(useTrustedRemoteGifOriginsStore.getState().isOriginTrusted("alice@example.org", "https://untrusted.example")).toBe(false);
  });

  it("renders empty-state category tiles safely, skips untrusted covers, searches immediately on click, and clears back to categories", async () => {
    vi.useFakeTimers();
    const proxyMock = stubRemoteAnimatedImageProxy();
    fetchGifSearchMock.mockImplementation(async (
      _clientId: string | null,
      _expectedBaseUrl: string,
      endpoint: GifSearchEndpointKind,
    ): Promise<AuthenticatedGifSearchResponse> => {
      if (endpoint.kind === "categories") {
        return {
          outcome: "response",
          status: 200,
          authMode: "none",
          body: JSON.stringify({
            tags: [
              {
                name: "Yes",
                searchterm: "yes",
                image: "https://tenor.test/media/1.sig/yes.gif",
              },
              {
                name: "External",
                searchterm: "external",
                image: "https://untrusted.example/cover.gif",
              },
            ],
          }),
        };
      }
      return {
        outcome: "response",
        status: 200,
        authMode: "none",
        body: JSON.stringify({
          next: null,
          results: [tenorResult(endpoint.query)],
        }),
      };
    });

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test",
        customResults: [],
        onSelect: vi.fn().mockResolvedValue(undefined),
      }));
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-gif-category-tile="yes"]')).not.toBeNull();
      expect(container.querySelector('[data-gif-category-tile="external"]')).not.toBeNull();
      expect(container.querySelector('img[data-gif-category-image="yes"]')?.getAttribute("src")).toMatch(/^blob:/);
    });

    // Untrusted cross-origin category cover is never fetched via IPC.
    expect(proxyMock).toHaveBeenCalledWith("https://tenor.test/media/1.sig/yes.gif");
    expect(proxyMock).not.toHaveBeenCalledWith("https://untrusted.example/cover.gif");
    expect(container.querySelector('img[data-gif-category-image="external"]')).toBeNull();

    // Clicking a category puts the clean term ("yes") in the input and searches immediately (no 350 ms wait).
    const yesTile = container.querySelector<HTMLButtonElement>('[data-gif-category-tile="yes"]');
    await act(async () => {
      yesTile?.click();
    });

    const input = container.querySelector<HTMLInputElement>("input");
    expect(input?.value).toBe("yes");
    await vi.waitFor(() => {
      expect(fetchGifSearchMock).toHaveBeenCalledWith(
        "alice@example.org",
        "https://tenor.test",
        { kind: "search", query: "yes", limit: 24, pos: null },
      );
      expect(container.querySelector('img[data-gif-preview-url="https://tenor.test/yes-preview.gif"]')).not.toBeNull();
    });

    // Clicking the clear button resets query and returns straight to the cached category grid.
    const clearButton = container.querySelector<HTMLButtonElement>('button[aria-label="Clear GIF search"]');
    expect(clearButton).not.toBeNull();
    await act(async () => {
      clearButton?.click();
    });
    expect(input?.value).toBe("");
    await vi.waitFor(() => {
      expect(container.querySelector('[data-gif-categories-grid="true"]')).not.toBeNull();
    });
  });

  it("uses the required Search KLIPY attribution placeholder for KLIPY endpoints and preserves default placeholders otherwise", async () => {
    stubGifSearch(fetchGifSearchMock);

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://api.klipy.com/v2",
        customResults: [],
        onSelect: vi.fn().mockResolvedValue(undefined),
      }));
    });

    expect(container.querySelector("input")?.getAttribute("placeholder")).toBe("Search KLIPY");

    const stickersButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "STICKERS");
    await act(async () => {
      stickersButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("input")?.getAttribute("placeholder")).toBe("Search stickers");

    const gifButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "GIF");
    await act(async () => {
      gifButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector("input")?.getAttribute("placeholder")).toBe("Search KLIPY");

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://tenor.test",
        customResults: [],
        onSelect: vi.fn().mockResolvedValue(undefined),
      }));
    });
    expect(container.querySelector("input")?.getAttribute("placeholder")).toBe("Search GIFs");
  });

  it("shows the untrusted-origin banner in search-prompt state for untrusted category covers and loads covers once allowed", async () => {
    const proxyMock = stubRemoteAnimatedImageProxy();
    fetchGifSearchMock.mockResolvedValue({
      outcome: "response",
      status: 200,
      authMode: "api_key",
      body: JSON.stringify({
        tags: [
          {
            name: "Cats",
            searchterm: "cats",
            image: "https://static.klipy.com/cat.gif",
          },
        ],
      }),
    });

    await act(async () => {
      root.render(createElement(GifPicker, {
        enabled: true,
        remoteSearchEnabled: true,
        customSearchUrl: "https://api.klipy.com/v2",
        customResults: [],
        onSelect: vi.fn().mockResolvedValue(undefined),
      }));
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-gif-category-tile="cats"]')).not.toBeNull();
      const banner = container.querySelector('[data-gif-untrusted-banner="true"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("static.klipy.com");
      expect(banner?.textContent).toContain("(1)");
    });

    expect(proxyMock).not.toHaveBeenCalledWith("https://static.klipy.com/cat.gif");
    expect(container.querySelector('img[data-gif-category-image="cats"]')).toBeNull();

    const allowButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Always load images from https://static.klipy.com"]',
    );
    expect(allowButton).not.toBeNull();
    await act(async () => {
      allowButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      const cover = container.querySelector<HTMLImageElement>('img[data-gif-category-image="cats"]');
      expect(cover).not.toBeNull();
      expect(cover?.getAttribute("src")).toMatch(/^blob:/);
    });
    expect(proxyMock).toHaveBeenCalledWith("https://static.klipy.com/cat.gif");
    expect(useTrustedRemoteGifOriginsStore.getState().isOriginTrusted("alice@example.org", "https://static.klipy.com")).toBe(true);
    expect(container.querySelector('[data-gif-untrusted-banner="true"]')).toBeNull();
  });
});
