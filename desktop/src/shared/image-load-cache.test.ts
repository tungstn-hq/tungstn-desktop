// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearImageLoadCacheForClient,
  getImageLoadStatus,
  getRetainedImageCountForTests,
  markImageLoadFailed,
  markImageLoaded,
  preloadImage,
  resetImageLoadCache,
} from "./image-load-cache";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import { scopedMediaUrl } from "./media-thumbnail-cache-url";

vi.mock("@/features/spaces", () => ({
  SpaceContextMenu: ({ children }: { children: React.ReactNode }) => children,
}));

import { SpaceHeader } from "@/features/room-list/components/room-list-sections";
import type { SpaceSummary } from "@/core/types";

class MockImage {
  static instances: MockImage[] = [];
  decoding = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private _src = "";

  constructor() {
    MockImage.instances.push(this);
  }

  get src(): string {
    return this._src;
  }

  set src(value: string) {
    this._src = value;
  }
}

describe("image-load-cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockImage.instances = [];
    vi.stubGlobal("Image", MockImage);
    resetImageLoadCache();
  });

  afterEach(() => {
    resetImageLoadCache();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("skips ok, loading, and error statuses in preloadImage and releases retained images on onload and onerror", () => {
    const okUrl = "tungstn-media-playback://media?source=mxc%3A%2F%2Fexample.org%2Fok&clientId=alice";
    const errUrl = "tungstn-media-playback://media?source=mxc%3A%2F%2Fexample.org%2Ferr&clientId=alice";

    preloadImage(okUrl);
    expect(MockImage.instances).toHaveLength(1);
    expect(getImageLoadStatus(okUrl)).toBe("loading");
    expect(getRetainedImageCountForTests()).toBe(1);

    // Duplicate preload while loading is skipped.
    preloadImage(okUrl);
    expect(MockImage.instances).toHaveLength(1);

    // onload marks ok AND deletes retained image reference (no memory leak).
    MockImage.instances[0]!.onload?.();
    expect(getImageLoadStatus(okUrl)).toBe("ok");
    expect(getRetainedImageCountForTests()).toBe(0);
    preloadImage(okUrl);
    expect(MockImage.instances).toHaveLength(1);

    // onerror marks error, releases retained image, and blocks preloadImage for 10m TTL.
    preloadImage(errUrl);
    expect(MockImage.instances).toHaveLength(2);
    expect(getRetainedImageCountForTests()).toBe(1);
    MockImage.instances[1]!.onerror?.();
    expect(getImageLoadStatus(errUrl)).toBe("error");
    expect(getRetainedImageCountForTests()).toBe(0);

    preloadImage(errUrl);
    expect(MockImage.instances).toHaveLength(2);

    // After 10m TTL expires, preloadImage can retry.
    vi.advanceTimersByTime(10 * 60_000);
    expect(getImageLoadStatus(errUrl)).toBeUndefined();
    preloadImage(errUrl);
    expect(MockImage.instances).toHaveLength(3);
  });

  it("bounds imageStatus at 2,000 entries and retainedImages at 256 entries", () => {
    for (let i = 0; i < 2_050; i += 1) {
      markImageLoaded(`tungstn-media-playback://media?source=mxc%3A%2F%2Fe%2F${i}&clientId=a`);
    }
    expect(
      getImageLoadStatus("tungstn-media-playback://media?source=mxc%3A%2F%2Fe%2F0&clientId=a"),
    ).toBeUndefined();
    expect(
      getImageLoadStatus("tungstn-media-playback://media?source=mxc%3A%2F%2Fe%2F2049&clientId=a"),
    ).toBe("ok");

    resetImageLoadCache();
    for (let i = 0; i < 300; i += 1) {
      preloadImage(`tungstn-media-playback://media?source=mxc%3A%2F%2Fe%2Fp${i}&clientId=a`);
    }
    expect(getRetainedImageCountForTests()).toBe(256);
  });

  it("clears per client, ignores stale callbacks, and resets on workspace reset", () => {
    const aliceUrl = "tungstn-media-playback://media?source=mxc%3A%2F%2Fe%2Fa&clientId=alice";
    const bobUrl = "tungstn-media-playback://media?source=mxc%3A%2F%2Fe%2Fb&clientId=bob";

    preloadImage(aliceUrl);
    markImageLoaded(bobUrl);
    clearImageLoadCacheForClient("alice");
    expect(getImageLoadStatus(aliceUrl)).toBeUndefined();
    expect(getImageLoadStatus(bobUrl)).toBe("ok");

    MockImage.instances[0]!.onload?.();
    expect(getImageLoadStatus(aliceUrl)).toBeUndefined();

    resetRegisteredActiveWorkspaceState();
    expect(getImageLoadStatus(bobUrl)).toBeUndefined();
  });

  it("SpaceHeader skips mounting <img> when bannerUrl is already failed or encounters an error", async () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root: Root = createRoot(container);

    const space: SpaceSummary = {
      client_id: "alice@example.org",
      space_id: "!space:example.org",
      display_name: "Broken Space",
      order: null,
      avatar_url: null,
      banner_url: "mxc://dead.example/banner",
      topic: null,
      permalink: null,
      room_version: "10",
      upgrade: {
        predecessor_room_id: null,
        successor_room_id: null,
        successor_reason: null,
      },
      membership: "Joined",
    };
    const bannerUrl = scopedMediaUrl(space.client_id, space.banner_url)!;

    try {
      // Pre-failed bannerUrl must not mount <img> at all.
      markImageLoadFailed(bannerUrl);
      await act(async () => {
        root.render(createElement(SpaceHeader, { space, onOpenSummary: vi.fn() }));
      });
      expect(container.querySelector("img")).toBeNull();

      // Fresh banner mounts <img>, then unmounts it after onError.
      resetImageLoadCache();
      await act(async () => {
        root.render(createElement(SpaceHeader, { space: null, onOpenSummary: vi.fn() }));
      });
      await act(async () => {
        root.render(createElement(SpaceHeader, { space, onOpenSummary: vi.fn() }));
      });
      const img = container.querySelector("img");
      expect(img?.getAttribute("src")).toBe(bannerUrl);

      await act(async () => {
        img!.dispatchEvent(new Event("error"));
      });
      expect(container.querySelector("img")).toBeNull();
      expect(getImageLoadStatus(bannerUrl)).toBe("error");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});
