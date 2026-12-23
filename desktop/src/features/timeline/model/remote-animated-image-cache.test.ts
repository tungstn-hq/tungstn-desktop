// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { RemoteAnimatedImageResult } from "@/core/platform/remote-animated-image";
import {
  aliasCachedRemoteAnimatedImagePreview,
  approveRemoteAnimatedImageForSession,
  clearRemoteAnimatedImageCache,
  isRemoteAnimatedImageSessionApproved,
  loadRemoteAnimatedImageForClient,
  MAX_CACHEABLE_ENTRY_BYTES,
  MAX_CACHED_BYTES,
  MAX_CACHED_PREVIEWS,
  MAX_PREVIEW_ALIASES,
  MAX_SESSION_APPROVED_URLS,
  NEGATIVE_TTL_MS,
  POSITIVE_TTL_MS,
  PreviewCancelledError,
  retainCachedRemoteAnimatedImage,
} from "./remote-animated-image-cache";

const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

describe("remote-animated-image-cache", () => {
  let blobCounter = 0;
  let createObjectUrlSpy: MockInstance<(obj: Blob | MediaSource) => string>;
  let revokeObjectUrlSpy: MockInstance<(url: string) => void>;

  beforeEach(() => {
    blobCounter = 0;
    clearRemoteAnimatedImageCache();
    createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      blobCounter += 1;
      return `blob:null/mock-${blobCounter}`;
    });
    revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  });

  afterEach(() => {
    clearRemoteAnimatedImageCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("creates validated blob URLs, canonicalizes fragments, and isolates cache by clientId", async () => {
    const loader = vi.fn(async (): Promise<RemoteAnimatedImageResult> => ({
      ok: true,
      bytes: GIF_BYTES,
      mimeType: "image/gif",
    }));

    const resA = await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/cat.gif#one", { loader });
    expect(resA.ok).toBe(true);
    if (!resA.ok) return;
    expect(resA.handle.objectUrl).toBe("blob:null/mock-1");
    expect(resA.handle.mimeType).toBe("image/gif");

    const hitFragment = retainCachedRemoteAnimatedImage("alice", "https://cdn.example/cat.gif#two");
    expect(hitFragment?.objectUrl).toBe("blob:null/mock-1");
    expect(loader).toHaveBeenCalledExactlyOnceWith("https://cdn.example/cat.gif");

    expect(retainCachedRemoteAnimatedImage("bob", "https://cdn.example/cat.gif")).toBeNull();
    const resB = await loadRemoteAnimatedImageForClient("bob", "https://cdn.example/cat.gif", { loader });
    expect(resB.ok).toBe(true);
    if (!resB.ok) return;
    expect(resB.handle.objectUrl).toBe("blob:null/mock-2");
    expect(loader).toHaveBeenCalledTimes(2);

    hitFragment?.release();
    resA.handle.release();
    resB.handle.release();
  });

  it("rejects invalid or cleartext URLs without invoking loader", async () => {
    const loader = vi.fn(async (): Promise<RemoteAnimatedImageResult> => ({
      ok: true,
      bytes: GIF_BYTES,
      mimeType: "image/gif",
    }));

    const result = await loadRemoteAnimatedImageForClient("alice", "http://cdn.example/cat.gif", { loader });
    expect(result).toEqual({ ok: false, reason: "invalid_url", retryable: false });
    expect(loader).not.toHaveBeenCalled();
  });

  it("makes release() idempotent and defers URL.revokeObjectURL on LRU eviction until refCount reaches 0", async () => {
    const loader = vi.fn(async (): Promise<RemoteAnimatedImageResult> => ({
      ok: true,
      bytes: new Uint8Array(16),
      mimeType: "image/webp",
    }));

    const first = await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/0.webp", { loader });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const secondHolder = retainCachedRemoteAnimatedImage("alice", "https://cdn.example/0.webp");
    expect(secondHolder).not.toBeNull();

    // Evict entry 0 by filling past MAX_CACHED_PREVIEWS.
    for (let index = 1; index <= MAX_CACHED_PREVIEWS; index += 1) {
      const next = await loadRemoteAnimatedImageForClient("alice", `https://cdn.example/${index}.webp`, { loader });
      if (next.ok) next.handle.release();
    }

    expect(retainCachedRemoteAnimatedImage("alice", "https://cdn.example/0.webp")).toBeNull();
    expect(revokeObjectUrlSpy).not.toHaveBeenCalledWith(first.handle.objectUrl);

    // Calling release() twice on the first handle must not decrement refCount past 1.
    first.handle.release();
    first.handle.release();
    expect(revokeObjectUrlSpy).not.toHaveBeenCalledWith(first.handle.objectUrl);

    // Last holder releases -> revokes exactly once.
    secondHolder!.release();
    secondHolder!.release();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith(first.handle.objectUrl);
    expect(
      revokeObjectUrlSpy.mock.calls.filter(([url]) => url === first.handle.objectUrl),
    ).toHaveLength(1);
  });

  it("enforces positive byte cap and TTL expiry", async () => {
    vi.useFakeTimers();
    const chunk = new Uint8Array(10 * 1024 * 1024);
    const loader = vi.fn(async (): Promise<RemoteAnimatedImageResult> => ({
      ok: true,
      bytes: chunk,
      mimeType: "image/gif",
    }));

    const countToExceed = Math.floor(MAX_CACHED_BYTES / chunk.byteLength) + 1;
    for (let index = 0; index < countToExceed; index += 1) {
      const res = await loadRemoteAnimatedImageForClient("alice", `https://cdn.example/big-${index}.gif`, { loader });
      if (res.ok) res.handle.release();
    }
    expect(retainCachedRemoteAnimatedImage("alice", "https://cdn.example/big-0.gif")).toBeNull();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:null/mock-1");

    vi.advanceTimersByTime(POSITIVE_TTL_MS + 1);
    expect(
      retainCachedRemoteAnimatedImage("alice", `https://cdn.example/big-${countToExceed - 1}.gif`),
    ).toBeNull();
  });

  it("handles oversized (> MAX_CACHEABLE_ENTRY_BYTES) items without caching and revokes on release or scoped clear", async () => {
    const oversized = new Uint8Array(MAX_CACHEABLE_ENTRY_BYTES + 1024);
    const gate = deferred<RemoteAnimatedImageResult>();
    const loader = vi.fn(() => gate.promise);

    const p1 = loadRemoteAnimatedImageForClient("alice", "https://cdn.example/huge.gif", { loader });
    const p2 = loadRemoteAnimatedImageForClient("alice", "https://cdn.example/huge.gif", { loader });
    gate.resolve({ ok: true, bytes: oversized, mimeType: "image/gif" });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    // Not inserted into positive cache.
    expect(retainCachedRemoteAnimatedImage("alice", "https://cdn.example/huge.gif")).toBeNull();

    r1.handle.release();
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled();
    r2.handle.release();
    expect(revokeObjectUrlSpy).toHaveBeenCalledExactlyOnceWith(r1.handle.objectUrl);

    // Scoped clear revokes active uncached handle immediately for that account only.
    const r3 = await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/huge-2.gif", {
      loader: async () => ({ ok: true, bytes: oversized, mimeType: "image/gif" }),
    });
    const rBob = await loadRemoteAnimatedImageForClient("bob", "https://cdn.example/bob.gif", {
      loader: async () => ({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" }),
    });
    expect(r3.ok && rBob.ok).toBe(true);
    if (!r3.ok || !rBob.ok) return;

    clearRemoteAnimatedImageCache("alice");
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith(r3.handle.objectUrl);
    expect(revokeObjectUrlSpy).not.toHaveBeenCalledWith(rBob.handle.objectUrl);
    expect(retainCachedRemoteAnimatedImage("bob", "https://cdn.example/bob.gif")?.objectUrl).toBe(rBob.handle.objectUrl);
  });

  it("revokes scoped account entries without touching sibling accounts and guards stale in-flight responses", async () => {
    const staleGate = deferred<RemoteAnimatedImageResult>();
    const bobGate = deferred<RemoteAnimatedImageResult>();
    const loader = vi.fn((url: string) => (url.includes("alice") ? staleGate.promise : bobGate.promise));

    const aliceReq = loadRemoteAnimatedImageForClient("alice", "https://cdn.example/alice.gif", { loader });
    const bobReq = loadRemoteAnimatedImageForClient("bob", "https://cdn.example/bob.gif", { loader });

    approveRemoteAnimatedImageForSession("alice", "https://cdn.example/alice-sent.gif");
    approveRemoteAnimatedImageForSession("bob", "https://cdn.example/bob-sent.gif");

    clearRemoteAnimatedImageCache("alice");
    expect(await aliceReq).toEqual({ ok: false, reason: "cleared", retryable: true });
    expect(isRemoteAnimatedImageSessionApproved("alice", "https://cdn.example/alice-sent.gif")).toBe(false);
    expect(isRemoteAnimatedImageSessionApproved("bob", "https://cdn.example/bob-sent.gif")).toBe(true);

    // Resolving stale in-flight for alice must NOT create a leaked blob: URL or populate cache.
    const countBeforeStale = createObjectUrlSpy.mock.calls.length;
    staleGate.resolve({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" });
    await Promise.resolve();
    await Promise.resolve();
    expect(createObjectUrlSpy.mock.calls.length).toBe(countBeforeStale);
    expect(retainCachedRemoteAnimatedImage("alice", "https://cdn.example/alice.gif")).toBeNull();

    // Bob's in-flight request still resolves normally.
    bobGate.resolve({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" });
    const bobResult = await bobReq;
    expect(bobResult.ok).toBe(true);
    if (bobResult.ok) bobResult.handle.release();

    // Global clear immediately revokes bob's live blob URL too.
    clearRemoteAnimatedImageCache();
    expect(revokeObjectUrlSpy).toHaveBeenCalled();
    expect(retainCachedRemoteAnimatedImage("bob", "https://cdn.example/bob.gif")).toBeNull();
    expect(isRemoteAnimatedImageSessionApproved("bob", "https://cdn.example/bob-sent.gif")).toBe(false);
  });

  it("prioritizes high-priority requests ahead of queued normal requests and skips cancelled queued items", async () => {
    const started: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred<RemoteAnimatedImageResult>>>();
    const loader = vi.fn((url: string) => {
      started.push(url);
      const gate = deferred<RemoteAnimatedImageResult>();
      gates.set(url, gate);
      return gate.promise;
    });

    const pSlots = [1, 2, 3, 4].map((n) => (
      loadRemoteAnimatedImageForClient("alice", `https://cdn.example/slot-${n}.gif`, { loader })
    ));

    let cancelNormal1 = false;
    const pNormal1 = loadRemoteAnimatedImageForClient("alice", "https://cdn.example/normal-1.gif", {
      loader,
      priority: "normal",
      isCancelled: () => cancelNormal1,
    });
    const pNormal2 = loadRemoteAnimatedImageForClient("alice", "https://cdn.example/normal-2.gif", {
      loader,
      priority: "normal",
    });
    const pHigh = loadRemoteAnimatedImageForClient("alice", "https://cdn.example/high.gif", {
      loader,
      priority: "high",
    });

    cancelNormal1 = true;
    await vi.waitFor(() => expect(started).toHaveLength(4));

    gates.get("https://cdn.example/slot-1.gif")!.resolve({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" });
    await vi.waitFor(() => expect(started).toContain("https://cdn.example/high.gif"));
    expect(started[4]).toBe("https://cdn.example/high.gif");

    gates.get("https://cdn.example/slot-2.gif")!.resolve({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" });
    await expect(pNormal1).rejects.toBeInstanceOf(PreviewCancelledError);
    await vi.waitFor(() => expect(started).toContain("https://cdn.example/normal-2.gif"));
    expect(started).not.toContain("https://cdn.example/normal-1.gif");

    for (const gate of gates.values()) {
      gate.resolve({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" });
    }
    await Promise.all([...pSlots, pNormal2, pHigh]);
  });

  it("negatively caches deterministic failures only and honors bypassNegativeCache", async () => {
    vi.useFakeTimers();
    const loader = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: "too_large", retryable: false } satisfies RemoteAnimatedImageResult)
      .mockResolvedValueOnce({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" } satisfies RemoteAnimatedImageResult)
      .mockResolvedValueOnce({ ok: false, reason: "queue_full", retryable: true } satisfies RemoteAnimatedImageResult)
      .mockResolvedValueOnce({ ok: false, reason: "timeout", retryable: true } satisfies RemoteAnimatedImageResult)
      .mockResolvedValueOnce({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" } satisfies RemoteAnimatedImageResult);

    expect(await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/heavy.gif", { loader }))
      .toEqual({ ok: false, reason: "too_large", retryable: false });
    // Served from negative cache without calling loader again.
    expect(await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/heavy.gif", { loader }))
      .toEqual({ ok: false, reason: "too_large", retryable: false });
    expect(loader).toHaveBeenCalledTimes(1);

    // Manual bypass retries immediately and passes { bypassNegativeCache: true }.
    const retried = await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/heavy.gif", {
      loader,
      bypassNegativeCache: true,
    });
    expect(retried.ok).toBe(true);
    expect(loader).toHaveBeenLastCalledWith("https://cdn.example/heavy.gif", { bypassNegativeCache: true });

    // Retryable failures (queue_full, timeout) never enter negative cache.
    expect(await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/flaky.gif", { loader }))
      .toEqual({ ok: false, reason: "queue_full", retryable: true });
    expect(await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/flaky.gif", { loader }))
      .toEqual({ ok: false, reason: "timeout", retryable: true });
    expect((await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/flaky.gif", { loader })).ok)
      .toBe(true);

    // Negative cache expires after NEGATIVE_TTL_MS.
    const expLoader = vi.fn(async (): Promise<RemoteAnimatedImageResult> => ({
      ok: false,
      reason: "http_status",
      retryable: false,
    }));
    await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/404.gif", { loader: expLoader });
    await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/404.gif", { loader: expLoader });
    expect(expLoader).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(NEGATIVE_TTL_MS + 1);
    await loadRemoteAnimatedImageForClient("alice", "https://cdn.example/404.gif", { loader: expLoader });
    expect(expLoader).toHaveBeenCalledTimes(2);
  });

  it("bounds sessionApprovedUrls as a FIFO set per account", () => {
    for (let index = 0; index < MAX_SESSION_APPROVED_URLS + 3; index += 1) {
      approveRemoteAnimatedImageForSession("alice", `https://cdn.example/sent-${index}.gif#frag`);
    }
    expect(isRemoteAnimatedImageSessionApproved("alice", "https://cdn.example/sent-0.gif")).toBe(false);
    expect(isRemoteAnimatedImageSessionApproved("alice", "https://cdn.example/sent-2.gif")).toBe(false);
    expect(isRemoteAnimatedImageSessionApproved("alice", "https://cdn.example/sent-3.gif")).toBe(true);
    expect(
      isRemoteAnimatedImageSessionApproved("alice", `https://cdn.example/sent-${MAX_SESSION_APPROVED_URLS + 2}.gif`),
    ).toBe(true);
    expect(isRemoteAnimatedImageSessionApproved("bob", "https://cdn.example/sent-3.gif")).toBe(false);
  });

  it("prevents displaced in-flight failures from poisoning negativeCache and clears displaced waiters", async () => {
    const first = deferred<RemoteAnimatedImageResult>();
    const second = deferred<RemoteAnimatedImageResult>();
    const third = deferred<RemoteAnimatedImageResult>();
    const loader = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);

    const url = "https://cdn.example/huge.gif";
    const reqA = loadRemoteAnimatedImageForClient("alice", url, { loader });
    const reqB = loadRemoteAnimatedImageForClient("alice", url, {
      loader,
      bypassNegativeCache: true,
    });

    const oversized = new Uint8Array(MAX_CACHEABLE_ENTRY_BYTES + 1);
    oversized[0] = 0x47;
    second.resolve({ ok: true, bytes: oversized, mimeType: "image/gif" });
    const resB = await reqB;
    expect(resB.ok).toBe(true);
    if (resB.ok) resB.handle.release();

    // Stale displaced attempt A settles with deterministic failure; must not poison negativeCache.
    first.resolve({ ok: false, reason: "http_status", retryable: false });
    expect(await reqA).toEqual({ ok: false, reason: "http_status", retryable: false });

    const reqC = loadRemoteAnimatedImageForClient("alice", url, { loader });
    third.resolve({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" });
    const resC = await reqC;
    expect(loader).toHaveBeenCalledTimes(3);
    expect(resC.ok).toBe(true);
    if (resC.ok) resC.handle.release();

    // Displaced in-flight waiters settle immediately on clearRemoteAnimatedImageCache.
    const d1 = deferred<RemoteAnimatedImageResult>();
    const d2 = deferred<RemoteAnimatedImageResult>();
    const clearLoader = vi.fn()
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise);
    const displaced = loadRemoteAnimatedImageForClient("alice", "https://cdn.example/race.gif", {
      loader: clearLoader,
    });
    const replacement = loadRemoteAnimatedImageForClient("alice", "https://cdn.example/race.gif", {
      loader: clearLoader,
      bypassNegativeCache: true,
    });
    clearRemoteAnimatedImageCache("alice");
    expect(await displaced).toEqual({ ok: false, reason: "cleared", retryable: true });
    expect(await replacement).toEqual({ ok: false, reason: "cleared", retryable: true });
  });

  it("evicts stale negative-cache entries immediately when bypassNegativeCache starts", async () => {
    const loader = vi.fn()
      .mockResolvedValueOnce({ ok: false, reason: "http_status", retryable: false })
      .mockResolvedValueOnce({ ok: false, reason: "timeout", retryable: true })
      .mockResolvedValueOnce({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" });

    const url = "https://cdn.example/flaky.gif";
    expect(await loadRemoteAnimatedImageForClient("alice", url, { loader })).toEqual({
      ok: false,
      reason: "http_status",
      retryable: false,
    });
    // Manual retry clears old deterministic negative entry even when retry hits transient timeout.
    expect(
      await loadRemoteAnimatedImageForClient("alice", url, { loader, bypassNegativeCache: true }),
    ).toEqual({ ok: false, reason: "timeout", retryable: true });

    const recovered = await loadRemoteAnimatedImageForClient("alice", url, { loader });
    expect(recovered.ok).toBe(true);
    expect(loader).toHaveBeenCalledTimes(3);
    if (recovered.ok) recovered.handle.release();
  });

  it("aliases cached previews with ref-counting, upgrades to full-res on load, and wipes per client", async () => {
    const previewUrl = "https://matrix.tungstn.io/gif-search/media/1.sig/abc.gif";
    const fullUrl = "https://i.pinimg.com/originals/cat.gif";
    const fullBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x02]);

    const loadedPreview = await loadRemoteAnimatedImageForClient("alice", previewUrl, {
      loader: async () => ({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" }),
    });
    expect(loadedPreview.ok).toBe(true);
    if (!loadedPreview.ok) return;
    const previewObjectUrl = loadedPreview.handle.objectUrl;
    expect(loadedPreview.handle.isPreviewAlias).toBe(false);

    expect(aliasCachedRemoteAnimatedImagePreview("alice", previewUrl, fullUrl)).toBe(true);
    // Drop the picker tile handle and evict the preview key from positiveCache; alias keeps blob alive.
    loadedPreview.handle.release();
    for (let index = 0; index < MAX_CACHED_PREVIEWS; index += 1) {
      const filler = await loadRemoteAnimatedImageForClient("alice", `https://cdn.example/f-${index}.gif`, {
        loader: async () => ({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" }),
      });
      if (filler.ok) filler.handle.release();
    }
    expect(revokeObjectUrlSpy).not.toHaveBeenCalledWith(previewObjectUrl);

    // Scoped to alice; bob cannot see the alias.
    expect(retainCachedRemoteAnimatedImage("bob", fullUrl)).toBeNull();
    // allowPreviewAlias: false skips the alias.
    expect(retainCachedRemoteAnimatedImage("alice", fullUrl, { allowPreviewAlias: false })).toBeNull();

    const aliasHandle = retainCachedRemoteAnimatedImage("alice", fullUrl);
    expect(aliasHandle?.isPreviewAlias).toBe(true);
    expect(aliasHandle?.objectUrl).toBe(previewObjectUrl);

    // Loading full-res bypasses the alias and replaces it with a non-alias entry.
    const fullLoader = vi.fn().mockResolvedValue({ ok: true, bytes: fullBytes, mimeType: "image/gif" });
    const fullLoaded = await loadRemoteAnimatedImageForClient("alice", fullUrl, { loader: fullLoader });
    expect(fullLoader).toHaveBeenCalledTimes(1);
    expect(fullLoaded.ok).toBe(true);
    if (!fullLoaded.ok) return;
    expect(fullLoaded.handle.isPreviewAlias).toBe(false);
    expect(fullLoaded.handle.objectUrl).not.toBe(previewObjectUrl);

    // Releasing the last alias handle revokes the now-evicted preview blob.
    aliasHandle?.release();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith(previewObjectUrl);
    fullLoaded.handle.release();

    // Oversized live preview (> MAX_CACHEABLE_ENTRY_BYTES) can also be aliased while mounted.
    const oversized = new Uint8Array(MAX_CACHEABLE_ENTRY_BYTES + 1);
    oversized[0] = 0x47;
    const hugePreviewUrl = "https://matrix.tungstn.io/gif-search/media/2.sig/huge.gif";
    const hugeFullUrl = "https://mir-s3-cdn-cf.behance.net/huge.gif";
    const hugeLoaded = await loadRemoteAnimatedImageForClient("alice", hugePreviewUrl, {
      loader: async () => ({ ok: true, bytes: oversized, mimeType: "image/gif" }),
    });
    expect(hugeLoaded.ok).toBe(true);
    if (!hugeLoaded.ok) return;
    expect(aliasCachedRemoteAnimatedImagePreview("alice", hugePreviewUrl, hugeFullUrl)).toBe(true);
    hugeLoaded.handle.release();
    const retainedHuge = retainCachedRemoteAnimatedImage("alice", hugeFullUrl);
    expect(retainedHuge?.isPreviewAlias).toBe(true);
    retainedHuge?.release();

    // Scoped clear revokes alice's alias without disturbing bob's alias.
    const bobPreview = await loadRemoteAnimatedImageForClient("bob", previewUrl, {
      loader: async () => ({ ok: true, bytes: GIF_BYTES, mimeType: "image/gif" }),
    });
    expect(bobPreview.ok).toBe(true);
    if (bobPreview.ok) bobPreview.handle.release();
    expect(aliasCachedRemoteAnimatedImagePreview("bob", previewUrl, fullUrl)).toBe(true);

    clearRemoteAnimatedImageCache("alice");
    expect(retainCachedRemoteAnimatedImage("alice", hugeFullUrl)).toBeNull();
    const bobAlias = retainCachedRemoteAnimatedImage("bob", fullUrl);
    expect(bobAlias?.isPreviewAlias).toBe(true);
    bobAlias?.release();

    // Bounds previewAliases FIFO size.
    for (let index = 0; index < MAX_PREVIEW_ALIASES + 2; index += 1) {
      expect(
        aliasCachedRemoteAnimatedImagePreview("bob", previewUrl, `https://i.pinimg.com/fifo-${index}.gif`),
      ).toBe(true);
    }
    expect(retainCachedRemoteAnimatedImage("bob", "https://i.pinimg.com/fifo-0.gif")).toBeNull();
    const newestAlias = retainCachedRemoteAnimatedImage("bob", `https://i.pinimg.com/fifo-${MAX_PREVIEW_ALIASES + 1}.gif`);
    expect(newestAlias?.isPreviewAlias).toBe(true);
    newestAlias?.release();
  });
});
