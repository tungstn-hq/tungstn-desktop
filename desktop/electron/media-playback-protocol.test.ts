import { describe, expect, it, vi } from "vitest";
import { protocol } from "electron";
import { MEDIA_DOWNLOAD_SCHEME, MediaDownloadService } from "./media-downloads";
import { MEDIA_PLAYBACK_SCHEME, MediaPlaybackProtocolService } from "./media-playback-protocol";
import { registerPrivilegedProtocolSchemes } from "./protocols";
import { rendererCsp } from "./renderer-csp";
import { APP_ORIGIN } from "./security";
import { MEDIA_THUMBNAIL_CACHE_SCHEME, ThumbnailCacheService } from "./thumbnail-cache";

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp" },
  ipcMain: { handle: vi.fn() },
  protocol: {
    handle: vi.fn(),
    registerSchemesAsPrivileged: vi.fn(),
  },
  session: { defaultSession: { on: vi.fn() } },
}));

describe("MediaPlaybackProtocolService hardening", () => {
  it("keeps tungstn-media-playback: out of renderer CSP connect-src while retaining img-src and media-src", () => {
    const directives = new Map(
      rendererCsp.split("; ").map((entry) => {
        const [name, ...values] = entry.split(" ");
        return [name, values];
      }),
    );

    expect(directives.get("connect-src")).not.toContain("tungstn-media-playback:");
    expect(directives.get("img-src")).toContain("tungstn-media-playback:");
    expect(directives.get("media-src")).toContain("tungstn-media-playback:");
  });

  it("registers all media schemes with corsEnabled: false", () => {
    const registerMock = vi.mocked(protocol.registerSchemesAsPrivileged);
    registerMock.mockClear();

    registerPrivilegedProtocolSchemes();

    expect(registerMock).toHaveBeenCalledTimes(1);
    const schemes = registerMock.mock.calls[0]?.[0] ?? [];
    const byScheme = new Map(schemes.map((entry) => [entry.scheme, entry.privileges]));

    expect(byScheme.get(MEDIA_PLAYBACK_SCHEME)?.corsEnabled).toBe(false);
    expect(byScheme.get("mxc")?.corsEnabled).toBe(false);
    expect(byScheme.get("tungstn-media-download")?.corsEnabled).toBe(false);
    expect(byScheme.get("tungstn-media-cache")?.corsEnabled).toBe(false);
  });

  it("rejects retired tungstn-media-playback://soundboard requests with 400 without invoking sidecar", async () => {
    const sidecarInvoke = vi.fn();
    const service = new MediaPlaybackProtocolService({ sidecarInvoke });

    const res = await service.handlePlaybackRequest(
      new Request(
        "tungstn-media-playback://soundboard?accountId=acct-1&mxc=mxc%3A%2F%2Fexample.org%2Fhorn",
        { headers: { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN } },
      ),
    );

    expect(res.status).toBe(400);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(sidecarInvoke).not.toHaveBeenCalled();
  });

  it("rejects cross-site and third-party origin requests across mxc, playback, thumbnail-cache, and media-download protocols", async () => {
    const handleMock = vi.mocked(protocol.handle);
    handleMock.mockClear();
    const sidecarInvoke = vi.fn();

    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    playback.registerMxcProtocol();
    playback.registerPlaybackProtocol();

    const thumbnails = new ThumbnailCacheService({
      isTrustedIpcSender: () => true,
      policy: { isDev: false },
      sidecarInvoke,
    });
    thumbnails.registerProtocol();

    const downloads = new MediaDownloadService({
      getMainWindow: () => null,
      isTrustedIpcSender: () => true,
      policy: { isDev: false },
    });
    downloads.registerProtocol();

    const handlerByScheme = new Map(handleMock.mock.calls.map(([scheme, fn]) => [scheme, fn]));
    const cases: Array<[string, string]> = [
      ["mxc", "mxc://example.org/media"],
      [MEDIA_PLAYBACK_SCHEME, "tungstn-media-playback://media?clientId=a&source=mxc://example.org/media"],
      [MEDIA_THUMBNAIL_CACHE_SCHEME, "tungstn-media-cache://thumb?clientId=a&source=mxc://example.org/media&width=64&height=64&method=scale"],
      [MEDIA_DOWNLOAD_SCHEME, "tungstn-media-download://dl/a/key"],
    ];

    for (const [scheme, url] of cases) {
      const handler = handlerByScheme.get(scheme);
      expect(handler, scheme).toBeTypeOf("function");
      const rejectedHeaders: Array<Record<string, string> | undefined> = [
        undefined,
        { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" },
        { "Sec-Fetch-Site": "cross-site" },
        { Origin: "https://www.youtube-nocookie.com" },
        { Origin: "https://player.vimeo.com" },
        { Origin: "null" },
        { Referer: "blob:https://player.vimeo.com/550e8400-e29b-41d4-a716-446655440000" },
        { "Sec-Fetch-Site": "cross-site", Referer: "https://player.vimeo.com/video/76979871" },
      ];
      for (const headers of rejectedHeaders) {
        const res = await handler!(new Request(url, headers ? { headers } : undefined));
        expect(res.status, `${scheme} ${JSON.stringify(headers)}`).toBe(403);
      }

      // Realistic cross-scheme Fetch Metadata from the trusted app origin passes the 403 gate.
      const trustedCrossScheme = await handler!(
        new Request(scheme === "mxc" ? url : `${scheme}://invalid`, {
          headers: { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN },
        }),
      );
      expect(trustedCrossScheme.status, `${scheme} trusted cross-site`).not.toBe(403);
    }
    expect(sidecarInvoke).not.toHaveBeenCalled();
  });

  it("redacts URLs, mxc URIs, clientIds, and raw errors from production protocol warnings", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handleMock = vi.mocked(protocol.handle);
    handleMock.mockClear();

    const secretClientId = "alice-secret-client";
    const secretMxc = "mxc://secret-hs.example/private-media-id";
    const secretError = new Error("secret upstream error https://secret-hs.example/?token=xyz");
    const sidecarInvoke = vi.fn().mockRejectedValue(secretError);

    try {
      const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
      const playbackRes = await playback.handlePlaybackRequest(
        new Request(
          `tungstn-media-playback://media?clientId=${encodeURIComponent(secretClientId)}&source=${encodeURIComponent(secretMxc)}`,
          { headers: { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN } },
        ),
      );
      expect(playbackRes.status).toBe(502);

      const thumbnails = new ThumbnailCacheService({
        isTrustedIpcSender: () => true,
        policy: { isDev: false },
        sidecarInvoke,
      });
      thumbnails.registerProtocol();
      const thumbHandler = handleMock.mock.calls.find(([scheme]) => scheme === MEDIA_THUMBNAIL_CACHE_SCHEME)?.[1];
      expect(thumbHandler).toBeTypeOf("function");
      const thumbRes = await thumbHandler!(
        new Request(
          `tungstn-media-cache://thumbnail?clientId=${encodeURIComponent(secretClientId)}&source=${encodeURIComponent(secretMxc)}&width=64&height=64&method=scale`,
          { headers: { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN } },
        ),
      );
      expect(thumbRes.status).toBe(502);

      expect(warnSpy).toHaveBeenCalledWith("[media-playback] fetch failed");
      expect(warnSpy).toHaveBeenCalledWith("[thumbnail-cache] fetch failed");
      const logged = JSON.stringify(warnSpy.mock.calls);
      for (const secret of [secretClientId, secretMxc, "secret-hs.example", "token=xyz"]) {
        expect(logged).not.toContain(secret);
      }
      await thumbnails.invalidateForClient(secretClientId);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("coalesces concurrent playback fetches into a single sidecar call", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let resolveSidecar!: (value: { data: string; mimeType: string }) => void;
    const sidecarInvoke = vi.fn(
      () =>
        new Promise<{ data: string; mimeType: string }>((resolve) => {
          resolveSidecar = resolve;
        }),
    );

    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const makeRequest = () =>
      new Request(
        "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fshared",
        { headers: { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN } },
      );

    const firstPromise = playback.handlePlaybackRequest(makeRequest());
    const secondPromise = playback.handlePlaybackRequest(makeRequest());
    expect(sidecarInvoke).toHaveBeenCalledTimes(1);

    resolveSidecar({ data: pngBase64, mimeType: "image/png" });
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(Buffer.from(await first.arrayBuffer())).toEqual(Buffer.from(pngBase64, "base64"));
    expect(Buffer.from(await second.arrayBuffer())).toEqual(Buffer.from(pngBase64, "base64"));
  });

  it("caches static animation probes as 204 No Content with zero subsequent sidecar calls until invalidated", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const sidecarInvoke = vi.fn().mockResolvedValue({ data: pngBase64, mimeType: "image/png" });
    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const url =
      "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fstatic-avatar&animatedOnly=true";
    const makeRequest = () =>
      new Request(url, { headers: { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN } });

    const first = await playback.handlePlaybackRequest(makeRequest());
    expect(first.status).toBe(204);
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    expect(sidecarInvoke).toHaveBeenCalledTimes(1);

    // Repeated hovers hit the animation status cache without invoking sidecar.
    const second = await playback.handlePlaybackRequest(makeRequest());
    const third = await playback.handlePlaybackRequest(makeRequest());
    expect(second.status).toBe(204);
    expect(third.status).toBe(204);
    expect(sidecarInvoke).toHaveBeenCalledTimes(1);

    // Account invalidation clears the cached probe.
    playback.invalidateForClient("alice");
    const fourth = await playback.handlePlaybackRequest(makeRequest());
    expect(fourth.status).toBe(204);
    expect(sidecarInvoke).toHaveBeenCalledTimes(2);
  });

  it("negatively caches media playback failures for 60s (or retryAfterMs) and clears on invalidateForClient", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let now = 10_000;
    const sidecarInvoke = vi.fn().mockRejectedValue({
      kind: "MatrixApi",
      httpStatusCode: 502,
      message: "Bad Gateway",
    });

    try {
      const playback = new MediaPlaybackProtocolService({
        now: () => now,
        sidecarInvoke,
        policy: { isDev: false },
      });
      const url =
        "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fdead.example%2Fimg";
      const makeRequest = () =>
        new Request(url, { headers: { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN } });

      const first = await playback.handlePlaybackRequest(makeRequest());
      expect(first.status).toBe(502);
      expect(sidecarInvoke).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // Within 60s, served from negative cache with 0 sidecar calls and no extra warning.
      now += 59_999;
      const cached = await playback.handlePlaybackRequest(makeRequest());
      expect(cached.status).toBe(502);
      expect(sidecarInvoke).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);

      // After 60s, retries and honors longer retryAfterMs.
      sidecarInvoke.mockRejectedValueOnce({
        kind: "MatrixApi",
        httpStatusCode: 429,
        retryAfterMs: 120_000,
        message: "Rate limited",
      });
      now += 1;
      const retried = await playback.handlePlaybackRequest(makeRequest());
      expect(retried.status).toBe(502);
      expect(sidecarInvoke).toHaveBeenCalledTimes(2);

      now += 119_999;
      await playback.handlePlaybackRequest(makeRequest());
      expect(sidecarInvoke).toHaveBeenCalledTimes(2);

      // invalidateForClient clears the negative cache immediately.
      playback.invalidateForClient("alice");
      await playback.handlePlaybackRequest(makeRequest());
      expect(sidecarInvoke).toHaveBeenCalledTimes(3);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("prevents an in-flight failure during invalidateForClient from poisoning the next session", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let rejectFirst!: (error: unknown) => void;
      const sidecarInvoke = vi.fn()
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectFirst = reject;
            }),
        )
        .mockResolvedValueOnce({
          data: pngBase64,
          mimeType: "image/png",
        });

      const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
      const url =
        "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fmatrix.example%2Frace";
      const makeRequest = () =>
        new Request(url, { headers: { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN } });

      const firstPromise = playback.handlePlaybackRequest(makeRequest());
      // Logout / session reset while first fetch is still in flight.
      playback.invalidateForClient("alice");
      rejectFirst(new Error("aborted on logout"));
      const first = await firstPromise;
      expect(first.status).toBe(502);

      // Next session for alice must NOT hit a stale negative cache entry.
      const second = await playback.handlePlaybackRequest(makeRequest());
      expect(second.status).toBe(200);
      expect(sidecarInvoke).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
