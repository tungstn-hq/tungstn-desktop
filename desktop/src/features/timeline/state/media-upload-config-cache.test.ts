import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearMediaUploadConfigCache,
  getCachedMediaUploadConfig,
  resolveMediaUploadConfig,
  setCachedMediaUploadConfig,
} from "./media-upload-config-cache";

describe("media upload config per-client cache", () => {
  beforeEach(() => {
    clearMediaUploadConfigCache();
  });

  afterEach(() => {
    clearMediaUploadConfigCache();
    vi.restoreAllMocks();
  });

  it("caches successful lookups per client and falls back to the cached value on failure", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const fresh = await resolveMediaUploadConfig("client-a", async () => ({ maxUploadBytes: 4096 }));
    expect(fresh).toEqual({ maxUploadBytes: 4096 });
    expect(getCachedMediaUploadConfig("client-a")).toEqual({ maxUploadBytes: 4096 });

    const fallback = await resolveMediaUploadConfig("client-a", async () => {
      throw new Error("config endpoint unavailable");
    });
    expect(fallback).toEqual({ maxUploadBytes: 4096 });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("returns null on uncached failure and isolates caches across clients", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    setCachedMediaUploadConfig("client-a", { maxUploadBytes: 1024 });

    const clientBFallback = await resolveMediaUploadConfig("client-b", async () => {
      throw new Error("500");
    });
    expect(clientBFallback).toBeNull();
    expect(getCachedMediaUploadConfig("client-b")).toBeNull();
    expect(getCachedMediaUploadConfig("client-a")).toEqual({ maxUploadBytes: 1024 });
  });

  it("clears only the targeted client and ignores stale resolutions after clear", async () => {
    let resolveInFlight!: (value: { maxUploadBytes: number }) => void;
    const pending = new Promise<{ maxUploadBytes: number }>((resolve) => {
      resolveInFlight = resolve;
    });

    setCachedMediaUploadConfig("client-b", { maxUploadBytes: 2048 });
    const inFlight = resolveMediaUploadConfig("client-a", () => pending);

    clearMediaUploadConfigCache("client-a");
    expect(getCachedMediaUploadConfig("client-a")).toBeNull();
    expect(getCachedMediaUploadConfig("client-b")).toEqual({ maxUploadBytes: 2048 });

    resolveInFlight({ maxUploadBytes: 512 });
    await inFlight;
    expect(getCachedMediaUploadConfig("client-a")).toBeNull();
  });
});
