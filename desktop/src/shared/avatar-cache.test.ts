import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { avatarCache, avatarCacheUrl, preloadAvatar } from "./avatar-cache";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";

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

describe("avatar-cache", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockImage.instances = [];
    vi.stubGlobal("Image", MockImage);
    avatarCache.reset();
  });

  afterEach(() => {
    avatarCache.reset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("defaults preloadAvatar to the thumbnail URL rendered by Avatar, and respects animatedOnly/thumbnail overrides", () => {
    const mxc = "mxc://example.org/avatar1";
    const clientId = "alice@example.org";

    preloadAvatar(mxc, { clientId, size: "lg" });
    expect(MockImage.instances).toHaveLength(1);
    const expectedThumb = avatarCacheUrl(mxc, { clientId, size: "lg", thumbnail: true });
    expect(MockImage.instances[0]!.src).toBe(expectedThumb);
    expect(expectedThumb).toContain("tungstn-media-cache://thumbnail?");

    // Duplicate preload while loading is skipped.
    preloadAvatar(mxc, { clientId, size: "lg" });
    expect(MockImage.instances).toHaveLength(1);

    // animatedOnly=true defaults thumbnail to false.
    preloadAvatar(mxc, { clientId, size: "lg", animatedOnly: true });
    expect(MockImage.instances).toHaveLength(2);
    expect(MockImage.instances[1]!.src).toContain("tungstn-media-playback://media?");
    expect(MockImage.instances[1]!.src).toContain("animatedOnly=true");

    // Explicit thumbnail: false preloads original playback URL.
    preloadAvatar(mxc, { clientId, thumbnail: false });
    expect(MockImage.instances).toHaveLength(3);
    expect(MockImage.instances[2]!.src).toContain("tungstn-media-playback://media?");
    expect(MockImage.instances[2]!.src).not.toContain("animatedOnly=true");
  });

  it("expires normal errors after 10 minutes while retaining ok and animatedOnly errors for the session", () => {
    const mxc = "mxc://example.org/flaky";
    const clientId = "alice@example.org";
    const thumbUrl = avatarCacheUrl(mxc, { clientId, size: "md", thumbnail: true });
    const animatedUrl = avatarCacheUrl(mxc, {
      clientId,
      size: "md",
      animatedOnly: true,
      thumbnail: false,
    });
    const okUrl = avatarCacheUrl("mxc://example.org/ok", { clientId, size: "md", thumbnail: true });

    avatarCache.markError(thumbUrl);
    avatarCache.markError(animatedUrl);
    avatarCache.markOk(okUrl);

    expect(avatarCache.get(thumbUrl)).toBe("error");
    expect(avatarCache.get(animatedUrl)).toBe("error");
    expect(avatarCache.get(okUrl)).toBe("ok");

    // Preload skips fresh error.
    preloadAvatar(mxc, { clientId, size: "md" });
    expect(MockImage.instances).toHaveLength(0);

    // After 9m59s, still cached as error.
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(avatarCache.get(thumbUrl)).toBe("error");

    // At 10m, non-animatedOnly error expires and preloadAvatar can retry,
    // while animatedOnly error and ok remain cached for the session.
    vi.advanceTimersByTime(1);
    expect(avatarCache.get(thumbUrl)).toBeUndefined();
    expect(avatarCache.get(animatedUrl)).toBe("error");
    expect(avatarCache.get(okUrl)).toBe("ok");

    preloadAvatar(mxc, { clientId, size: "md" });
    expect(MockImage.instances).toHaveLength(1);
    MockImage.instances[0]!.onload?.();
    expect(avatarCache.get(thumbUrl)).toBe("ok");
  });

  it("bounds the cache LRU to 4,000 entries", () => {
    for (let i = 0; i < 4_050; i += 1) {
      avatarCache.markOk(`tungstn-media-cache://thumbnail?clientId=a&source=mxc%3A%2F%2Fe%2F${i}`);
    }
    expect(
      avatarCache.get("tungstn-media-cache://thumbnail?clientId=a&source=mxc%3A%2F%2Fe%2F0"),
    ).toBeUndefined();
    expect(
      avatarCache.get("tungstn-media-cache://thumbnail?clientId=a&source=mxc%3A%2F%2Fe%2F4049"),
    ).toBe("ok");
  });

  it("clears entries per client, ignores stale load callbacks, and resets on workspace reset", () => {
    const aliceUrl = avatarCacheUrl("mxc://example.org/a", {
      clientId: "alice@example.org",
      size: "md",
      thumbnail: true,
    });
    const bobUrl = avatarCacheUrl("mxc://example.org/b", {
      clientId: "bob@example.org",
      size: "md",
      thumbnail: true,
    });

    preloadAvatar("mxc://example.org/a", { clientId: "alice@example.org", size: "md" });
    avatarCache.markOk(bobUrl);
    expect(avatarCache.get(aliceUrl)).toBe("loading");

    avatarCache.clearForClient("alice@example.org");
    expect(avatarCache.get(aliceUrl)).toBeUndefined();
    expect(avatarCache.get(bobUrl)).toBe("ok");

    // Late onload from cleared client must not repopulate cache.
    MockImage.instances[0]!.onload?.();
    expect(avatarCache.get(aliceUrl)).toBeUndefined();

    // Registered active workspace reset clears remaining entries.
    resetRegisteredActiveWorkspaceState();
    expect(avatarCache.get(bobUrl)).toBeUndefined();
  });
});
