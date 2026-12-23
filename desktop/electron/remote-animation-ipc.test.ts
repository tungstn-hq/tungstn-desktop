import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RemoteAnimatedImageFailureReason,
  RemoteAnimatedImageResult,
} from "./preload-api";
import { registerRemoteAnimationIpc } from "./remote-animation-ipc";

const mocks = vi.hoisted(() => ({ handle: vi.fn(), process: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { handle: mocks.handle } }));
vi.mock("./remote-image-service", () => ({ runRemoteImage: mocks.process }));

const GIF89A_BYTES = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b,
]);
const GIF87A_BYTES = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b,
]);
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x12, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x4c, 0x05, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

type Handler = (
  event: unknown,
  raw: unknown,
  options?: unknown,
) => Promise<RemoteAnimatedImageResult>;

function getRegisteredHandler(): Handler {
  const call = mocks.handle.mock.calls[0];
  expect(call?.[0]).toBe("load-remote-animated-image");
  return call![1] as Handler;
}

describe("registerRemoteAnimationIpc", () => {
  beforeEach(() => {
    mocks.handle.mockReset();
    mocks.process.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("authenticates sender and validates raw URL and options strictly before fetching", async () => {
    const fetch = vi.fn(async () => ({ data: GIF89A_BYTES.toString("base64") }));
    const trusted = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    registerRemoteAnimationIpc(trusted, fetch);
    const request = getRegisteredHandler();

    await expect(request({}, "https://media.example/a.gif")).rejects.toThrow("Invalid image request");
    for (const badUrl of ["", 123, null, undefined, {}, "a".repeat(8193)]) {
      await expect(request({}, badUrl)).rejects.toThrow("Invalid image request");
    }
    class CustomOptions {
      bypassNegativeCache = true;
    }
    const symKey = Symbol("extra");
    for (const badOptions of [
      null,
      [],
      "true",
      42,
      true,
      new CustomOptions(),
      { extra: true },
      { bypassNegativeCache: "yes" },
      { bypassNegativeCache: true, extra: 1 },
      { [symKey]: true },
    ]) {
      await expect(
        request({}, "https://media.example/a.gif", badOptions),
      ).rejects.toThrow("Invalid image request");
    }
    expect(fetch).not.toHaveBeenCalled();

    const nullProtoOptions = Object.assign(Object.create(null) as object, {
      bypassNegativeCache: false,
    });
    const ok = await request({}, "https://media.example/a.gif", nullProtoOptions);
    expect(ok.ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("bypasses sharp, re-sniffs GIF/WebP, returns isolated plain Uint8Array, and serves cache hits", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ data: GIF89A_BYTES.toString("base64") })
      .mockResolvedValueOnce({ data: GIF87A_BYTES.toString("base64") })
      .mockResolvedValueOnce({ data: WEBP_BYTES.toString("base64") });
    registerRemoteAnimationIpc(() => true, fetch);
    const request = getRegisteredHandler();

    const gifRes = await request({}, "https://media.example/a.gif");
    expect(gifRes.ok).toBe(true);
    if (!gifRes.ok) throw new Error("expected ok");
    expect(gifRes.mimeType).toBe("image/gif");
    expect(gifRes.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(gifRes.bytes)).toBe(false);
    expect(Array.from(gifRes.bytes)).toEqual(Array.from(GIF89A_BYTES));

    // Mutating the caller's bytes must not corrupt the cached copy.
    gifRes.bytes[0] = 0x00;
    const cachedHit = await request({}, "https://media.example/a.gif");
    expect(cachedHit.ok).toBe(true);
    if (!cachedHit.ok) throw new Error("expected cached ok");
    expect(cachedHit.bytes[0]).toBe(0x47);
    expect(fetch).toHaveBeenCalledTimes(1);

    const gif87Res = await request({}, "https://media.example/b.gif");
    expect(gif87Res).toMatchObject({ ok: true, mimeType: "image/gif" });

    const webpRes = await request({}, "https://media.example/c.webp");
    expect(webpRes).toMatchObject({ ok: true, mimeType: "image/webp" });

    expect(mocks.process).not.toHaveBeenCalled();
  });

  it("rejects disguised non-GIF/WebP payloads and empty or >16 MiB responses", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const oversized = Buffer.alloc(16 * 1024 * 1024 + 1, 0x41);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ data: pngBytes.toString("base64") })
      .mockResolvedValueOnce({ data: Buffer.from("<svg></svg>").toString("base64") })
      .mockResolvedValueOnce({ data: "" })
      .mockResolvedValueOnce({ data: oversized.toString("base64") })
      .mockResolvedValueOnce({ notData: true });
    registerRemoteAnimationIpc(() => true, fetch);
    const request = getRegisteredHandler();

    await expect(request({}, "https://media.example/png.gif")).resolves.toEqual({
      ok: false,
      reason: "unsupported_mime",
      retryable: false,
    });
    await expect(request({}, "https://media.example/svg.gif")).resolves.toEqual({
      ok: false,
      reason: "unsupported_mime",
      retryable: false,
    });
    await expect(request({}, "https://media.example/empty.gif")).resolves.toEqual({
      ok: false,
      reason: "unsupported_mime",
      retryable: false,
    });
    await expect(request({}, "https://media.example/huge.gif")).resolves.toEqual({
      ok: false,
      reason: "too_large",
      retryable: false,
    });
    await expect(request({}, "https://media.example/malformed.gif")).resolves.toEqual({
      ok: false,
      reason: "unavailable",
      retryable: true,
    });
    expect(mocks.process).not.toHaveBeenCalled();
  });

  it("returns >8 MiB valid GIFs without caching them", async () => {
    const nineMiB = Buffer.alloc(9 * 1024 * 1024);
    GIF89A_BYTES.copy(nineMiB, 0);
    const encoded = nineMiB.toString("base64");
    const fetch = vi.fn(async () => ({ data: encoded }));
    registerRemoteAnimationIpc(() => true, fetch);
    const request = getRegisteredHandler();

    const first = await request({}, "https://media.example/large.gif");
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.mimeType).toBe("image/gif");
      expect(first.bytes.byteLength).toBe(nineMiB.byteLength);
      expect(Buffer.isBuffer(first.bytes)).toBe(false);
    }
    const second = await request({}, "https://media.example/large.gif");
    expect(second.ok).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("canonicalizes whitespace and #fragment while preserving explicit :443 port for Rust", async () => {
    const fetch = vi.fn(async () => ({ data: GIF89A_BYTES.toString("base64") }));
    registerRemoteAnimationIpc(() => true, fetch);
    const request = getRegisteredHandler();

    await request({}, "  https://media.example/cat.gif?v=1#frame-1  ");
    await request({}, "https://media.example/cat.gif?v=1#frame-2");
    await request({}, "https://media.example/cat.gif?v=1");
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://media.example/cat.gif?v=1");

    await request({}, "https://media.example:443/cat.gif#frag");
    expect(fetch).toHaveBeenLastCalledWith("https://media.example:443/cat.gif");
  });

  it("queues batches at max 4 active fetches, deduplicates in-flight URLs, and returns retryable queue_full without negative caching", async () => {
    let active = 0;
    let peakActive = 0;
    const gates: Array<() => void> = [];
    const fetch = vi.fn(
      () =>
        new Promise<{ data: string }>(resolve => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          gates.push(() => {
            active -= 1;
            resolve({ data: GIF89A_BYTES.toString("base64") });
          });
        }),
    );
    registerRemoteAnimationIpc(() => true, fetch);
    const request = getRegisteredHandler();

    const dupA = request({}, "https://media.example/dup.gif#a");
    const dupB = request({}, "https://media.example/dup.gif#b");
    const batch = Array.from({ length: 35 }, (_, i) =>
      request({}, `https://media.example/gif-${i}.gif`),
    );

    // 1 active dup + 3 active + 32 queued = full; next distinct URL fails fast as queue_full.
    await expect(request({}, "https://media.example/overflow.gif")).resolves.toEqual({
      ok: false,
      reason: "queue_full",
      retryable: true,
    });

    while (gates.length > 0) {
      gates.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }

    const [resA, resB, ...rest] = await Promise.all([dupA, dupB, ...batch]);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    if (resA.ok && resB.ok) {
      expect(resA.bytes).not.toBe(resB.bytes);
      expect(Array.from(resA.bytes)).toEqual(Array.from(GIF89A_BYTES));
    }
    expect(rest).toHaveLength(35);
    expect(rest.every(item => item.ok)).toBe(true);
    expect(peakActive).toBe(4);
    expect(fetch).toHaveBeenCalledTimes(36);

    // Overflow URL was never negatively cached; retrying succeeds immediately.
    const retryPromise = request({}, "https://media.example/overflow.gif");
    expect(gates).toHaveLength(1);
    gates.shift()!();
    await expect(retryPromise).resolves.toMatchObject({ ok: true, mimeType: "image/gif" });
  });

  it("clear() wipes caches, resolves queued callers as cleared without corrupting active slots, and drops stale in-flight writes", async () => {
    let active = 0;
    let peakAfterClear = 0;
    let trackingAfterClear = false;
    const gates: Array<{ resolve: (val: unknown) => void; reject: (err: unknown) => void }> = [];
    const fetch = vi.fn(
      () =>
        new Promise((resolve, reject) => {
          active += 1;
          if (trackingAfterClear) {
            peakAfterClear = Math.max(peakAfterClear, active);
          }
          gates.push({
            resolve: val => {
              active -= 1;
              resolve(val);
            },
            reject: err => {
              active -= 1;
              reject(err);
            },
          });
        }),
    );

    const controller = registerRemoteAnimationIpc(() => true, fetch);
    const request = getRegisteredHandler();

    // Seed positive cache and negative cache before testing clear().
    const seedOk = request({}, "https://media.example/cached.gif");
    gates.shift()!.resolve({ data: GIF89A_BYTES.toString("base64") });
    expect((await seedOk).ok).toBe(true);

    const seedNeg = request({}, "https://media.example/missing.gif");
    gates.shift()!.reject({
      kind: "Network",
      code: "RemoteAnimatedImageHttpStatus",
      httpStatusCode: 404,
      message: "Preview image unavailable",
    });
    expect(await seedNeg).toEqual({ ok: false, reason: "http_status", retryable: false });

    // Fill all 4 active slots + 3 queued slots.
    const activeReqs = Array.from({ length: 4 }, (_, i) =>
      request({}, `https://media.example/active-${i}.gif`),
    );
    const queuedReqs = Array.from({ length: 3 }, (_, i) =>
      request({}, `https://media.example/queued-${i}.gif`),
    );
    expect(gates).toHaveLength(4);

    controller.clear();

    // Queued callers resolve immediately as cleared and never invoke fetchImage.
    await expect(Promise.all(queuedReqs)).resolves.toEqual([
      { ok: false, reason: "cleared", retryable: true },
      { ok: false, reason: "cleared", retryable: true },
      { ok: false, reason: "cleared", retryable: true },
    ]);
    expect(fetch).toHaveBeenCalledTimes(6);

    // Resolve 3 stale active fetches with data and 1 with deterministic error — none may populate caches.
    gates.shift()!.resolve({ data: GIF89A_BYTES.toString("base64") });
    gates.shift()!.resolve({ data: GIF89A_BYTES.toString("base64") });
    gates.shift()!.resolve({ data: GIF89A_BYTES.toString("base64") });
    gates.shift()!.reject({
      kind: "Network",
      code: "RemoteAnimatedImageBlockedHost",
      httpStatusCode: null,
      message: "Preview image unavailable",
    });
    await expect(Promise.all(activeReqs)).resolves.toEqual([
      { ok: false, reason: "cleared", retryable: true },
      { ok: false, reason: "cleared", retryable: true },
      { ok: false, reason: "cleared", retryable: true },
      { ok: false, reason: "cleared", retryable: true },
    ]);

    // Verify active concurrency counter is clean (still caps strictly at 4) and prior caches are wiped.
    trackingAfterClear = true;
    const afterReqs = [
      request({}, "https://media.example/cached.gif"),
      request({}, "https://media.example/missing.gif"),
      request({}, "https://media.example/active-0.gif"),
      request({}, "https://media.example/active-3.gif"),
      request({}, "https://media.example/extra.gif"),
    ];
    expect(gates).toHaveLength(4);
    while (gates.length > 0) {
      gates.shift()!.resolve({ data: GIF89A_BYTES.toString("base64") });
      await Promise.resolve();
      await Promise.resolve();
    }
    const afterResults = await Promise.all(afterReqs);
    expect(afterResults.every(res => res.ok)).toBe(true);
    expect(peakAfterClear).toBe(4);
  });

  it("maps CommandErrorCode values, caches deterministic failures for 30s, skips transient failures, and honors bypassNegativeCache", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));

    const deterministicCases: Array<{
      code: string;
      httpStatusCode?: number | null;
      reason: RemoteAnimatedImageFailureReason;
    }> = [
      { code: "RemoteAnimatedImageUnsupportedScheme", reason: "unsupported_scheme" },
      { code: "RemoteAnimatedImageInvalidUrl", reason: "invalid_url" },
      { code: "RemoteAnimatedImageBlockedHost", reason: "blocked_host" },
      { code: "RemoteAnimatedImageUnsupportedExtension", reason: "unsupported_extension" },
      { code: "RemoteAnimatedImageRedirectBlocked", reason: "redirect_blocked" },
      { code: "RemoteAnimatedImageTooLarge", reason: "too_large" },
      { code: "RemoteAnimatedImageUnsupportedMime", reason: "unsupported_mime" },
      { code: "RemoteAnimatedImageInvalidImageHeader", reason: "invalid_image_header" },
      { code: "RemoteAnimatedImageFrameTooLarge", reason: "frame_too_large" },
      { code: "RemoteAnimatedImageTooManyFrames", reason: "too_many_frames" },
      { code: "RemoteAnimatedImageTotalPixelLimit", reason: "total_pixel_limit" },
      { code: "RemoteAnimatedImageHttpStatus", httpStatusCode: 400, reason: "http_status" },
      { code: "RemoteAnimatedImageHttpStatus", httpStatusCode: 403, reason: "http_status" },
      { code: "RemoteAnimatedImageHttpStatus", httpStatusCode: 404, reason: "http_status" },
      { code: "RemoteAnimatedImageHttpStatus", httpStatusCode: 410, reason: "http_status" },
    ];

    const fetch = vi.fn();
    registerRemoteAnimationIpc(() => true, fetch);
    const request = getRegisteredHandler();

    for (const [idx, item] of deterministicCases.entries()) {
      const url = `https://media.example/det-${idx}.gif`;
      fetch.mockRejectedValueOnce({
        kind: "Network",
        code: item.code,
        httpStatusCode: item.httpStatusCode ?? null,
        message: "Preview image unavailable",
      });
      await expect(request({}, url)).resolves.toEqual({
        ok: false,
        reason: item.reason,
        retryable: false,
      });
      // Cached negatively (including with different #fragment): no second fetch call.
      const callsBefore = fetch.mock.calls.length;
      await expect(request({}, `${url}#frag`)).resolves.toEqual({
        ok: false,
        reason: item.reason,
        retryable: false,
      });
      expect(fetch).toHaveBeenCalledTimes(callsBefore);
    }

    // bypassNegativeCache: true clears stale negative entry and retries immediately.
    fetch.mockResolvedValueOnce({ data: WEBP_BYTES.toString("base64") });
    await expect(
      request({}, "https://media.example/det-0.gif", { bypassNegativeCache: true }),
    ).resolves.toMatchObject({ ok: true, mimeType: "image/webp" });

    // Negative cache expires after 30 seconds.
    vi.advanceTimersByTime(30_000);
    fetch.mockResolvedValueOnce({ data: GIF89A_BYTES.toString("base64") });
    await expect(request({}, "https://media.example/det-1.gif")).resolves.toMatchObject({
      ok: true,
      mimeType: "image/gif",
    });

    // Transient / unknown failures are retryable and NEVER enter negative cache.
    const transientCases: Array<{
      error: unknown;
      reason: RemoteAnimatedImageFailureReason;
    }> = [
      { error: { kind: "Network", code: "RemoteAnimatedImageTimeout", message: "x" }, reason: "timeout" },
      { error: { kind: "Network", code: "RemoteAnimatedImageNetworkError", message: "x" }, reason: "network_error" },
      { error: { kind: "Network", code: "RemoteAnimatedImageHttpStatus", httpStatusCode: 429, message: "x" }, reason: "http_status" },
      { error: { kind: "Network", code: "RemoteAnimatedImageHttpStatus", httpStatusCode: 500, message: "x" }, reason: "http_status" },
      { error: { kind: "Network", code: "RemoteAnimatedImageHttpStatus", httpStatusCode: 503, message: "x" }, reason: "http_status" },
      { error: { kind: "Network", code: "RemoteAnimatedImageHttpStatus", httpStatusCode: null, message: "x" }, reason: "http_status" },
      { error: { kind: "Network", code: "toString", message: "x" }, reason: "unavailable" },
      { error: { kind: "Network", code: "UnknownFutureCode", message: "x" }, reason: "unavailable" },
      { error: new Error("Sidecar not running"), reason: "unavailable" },
    ];

    for (const [idx, item] of transientCases.entries()) {
      const url = `https://media.example/transient-${idx}.gif`;
      fetch.mockRejectedValueOnce(item.error);
      await expect(request({}, url)).resolves.toEqual({
        ok: false,
        reason: item.reason,
        retryable: true,
      });
      fetch.mockResolvedValueOnce({ data: GIF89A_BYTES.toString("base64") });
      await expect(request({}, url)).resolves.toMatchObject({
        ok: true,
        mimeType: "image/gif",
      });
    }
  });

  it("logs only static reason code without leaking URL, host, query, or error message", async () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    const fetch = vi.fn().mockRejectedValueOnce({
      kind: "Network",
      code: "RemoteAnimatedImageBlockedHost",
      httpStatusCode: null,
      message: "leaked-internal-detail-987",
    });
    registerRemoteAnimationIpc(() => true, fetch);
    const request = getRegisteredHandler();

    await request({}, "https://secret-host.example/private/anim.gif?token=secret-token-123");

    expect(debugSpy).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(debugSpy.mock.calls);
    expect(serialized).toContain("blocked_host");
    for (const secret of [
      "secret-host.example",
      "private/anim.gif",
      "secret-token-123",
      "leaked-internal-detail-987",
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });
});
