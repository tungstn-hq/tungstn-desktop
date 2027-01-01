import { describe, expect, it, vi } from "vitest";
import { protocol } from "electron";
import { MEDIA_DOWNLOAD_SCHEME, MediaDownloadService } from "./media-downloads";
import {
  MAX_CONCURRENT_EMOTICON_INFLIGHT,
  MAX_CONCURRENT_RANGE_INFLIGHT,
  MAX_CONCURRENT_RANGE_PER_CLIENT,
  MAX_EMOTICON_PLAYBACK_BYTES,
  MAX_MEDIA_RANGE_CHUNK_BYTES,
  MAX_QUEUED_RANGE_WAITERS,
  MEDIA_PLAYBACK_SCHEME,
  MediaPlaybackProtocolService,
} from "./media-playback-protocol";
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

  it("routes purpose=emoticon through fetch_emoticon_media and falls back unknown purpose to default fetch_media", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const gifBytes = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
    const webpBytes = Buffer.from("RIFFxxxxWEBP", "latin1");
    const sidecarInvoke = vi.fn()
      .mockResolvedValueOnce({ data: pngBytes.toString("base64"), mimeType: "text/html" })
      .mockResolvedValueOnce({ data: jpegBytes.toString("base64"), mimeType: "application/octet-stream" })
      .mockResolvedValueOnce({ data: gifBytes.toString("base64"), mimeType: "application/octet-stream" })
      .mockResolvedValueOnce({ data: webpBytes.toString("base64"), mimeType: "application/octet-stream" })
      .mockResolvedValueOnce({ data: pngBytes.toString("base64"), mimeType: "image/png" });

    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };

    const expectedTypes = [
      ["png", "image/png"],
      ["jpeg", "image/jpeg"],
      ["gif", "image/gif"],
      ["webp", "image/webp"],
    ] as const;

    for (const [id, expectedMime] of expectedTypes) {
      const res = await playback.handlePlaybackRequest(
        new Request(
          `tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2F${id}&purpose=emoticon&mimeType=image%2Fsvg%2Bxml`,
          { headers },
        ),
      );
      expect(res.status, id).toBe(200);
      expect(res.headers.get("Content-Type"), id).toBe(expectedMime);
      expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_emoticon_media", {
        clientId: "alice",
        url: `mxc://example.org/${id}`,
      });
    }

    const unknownPurposeRes = await playback.handlePlaybackRequest(
      new Request(
        "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fother&purpose=evil",
        { headers },
      ),
    );
    expect(unknownPurposeRes.status).toBe(200);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_media", {
      clientId: "alice",
      url: "mxc://example.org/other",
    });
  });

  it("rejects non-raster emoticon payloads with 415 and emoticon-scoped 60s negative cache without poisoning default playback", async () => {
    let now = 50_000;
    const mp4Bytes = Buffer.from("\x00\x00\x00\x14ftypisom\x00\x00\x00\x00mp41", "latin1");
    const avifBytes = Buffer.from("\x00\x00\x00\x10ftypavif\x00\x00\x00\x00", "latin1");
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const htmlBytes = Buffer.from("<!doctype html><html><body>hi</body></html>");
    const randomBytes = Buffer.from([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc]);

    const sidecarInvoke = vi.fn(async (command: string, args: unknown) => {
      const { url } = args as { url: string };
      if (url.endsWith("/video")) return { data: mp4Bytes.toString("base64"), mimeType: "video/mp4" };
      if (url.endsWith("/avif")) return { data: avifBytes.toString("base64"), mimeType: "image/avif" };
      if (url.endsWith("/svg")) return { data: svgBytes.toString("base64"), mimeType: "image/png" };
      if (url.endsWith("/html")) return { data: htmlBytes.toString("base64"), mimeType: "image/png" };
      if (url.endsWith("/bin")) return { data: randomBytes.toString("base64"), mimeType: "image/png" };
      throw new Error(`unexpected ${command} ${url}`);
    });

    const playback = new MediaPlaybackProtocolService({
      now: () => now,
      sidecarInvoke,
      policy: { isDev: false },
    });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };

    for (const id of ["video", "avif", "svg", "html", "bin"]) {
      const res = await playback.handlePlaybackRequest(
        new Request(
          `tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2F${id}&purpose=emoticon&mimeType=image%2Fpng`,
          { headers },
        ),
      );
      expect(res.status, id).toBe(415);
      expect(res.headers.get("X-Content-Type-Options"), id).toBe("nosniff");
      expect(res.headers.get("Content-Security-Policy"), id).toBe("default-src 'none'; sandbox");
      expect(res.headers.get("Cache-Control"), id).toBe("no-store");
    }

    const callsAfterInitialRejects = sidecarInvoke.mock.calls.length;
    expect(callsAfterInitialRejects).toBe(5);

    // Within 60s, a retry of the rejected video emoticon hits the emoticon-scoped 415 cache with 0 sidecar calls.
    now += 59_999;
    const cachedEmoticonRes = await playback.handlePlaybackRequest(
      new Request(
        "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fvideo&purpose=emoticon",
        { headers },
      ),
    );
    expect(cachedEmoticonRes.status).toBe(415);
    expect(sidecarInvoke).toHaveBeenCalledTimes(callsAfterInitialRejects);

    // The exact same MXC requested with default purpose MUST NOT be poisoned by the emoticon 415!
    const defaultVideoRes = await playback.handlePlaybackRequest(
      new Request(
        "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fvideo",
        { headers },
      ),
    );
    expect(defaultVideoRes.status).toBe(200);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_media", {
      clientId: "alice",
      url: "mxc://example.org/video",
    });

    // After 60s TTL expires, emoticon retries.
    now += 1;
    const retriedEmoticonRes = await playback.handlePlaybackRequest(
      new Request(
        "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fvideo&purpose=emoticon",
        { headers },
      ),
    );
    expect(retriedEmoticonRes.status).toBe(415);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_emoticon_media", {
      clientId: "alice",
      url: "mxc://example.org/video",
    });
  });

  it("isolates in-flight fetches by purpose and rejects oversized emoticon payloads before full base64 decode", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fromSpy = vi.spyOn(Buffer, "from");
    try {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      let resolveDefault!: (v: { data: string; mimeType: string }) => void;
      let resolveEmoticon!: (v: { data: string; mimeType: string }) => void;
      const sidecarInvoke = vi.fn((command: string) => {
        if (command === "fetch_media") {
          return new Promise((resolve) => { resolveDefault = resolve; });
        }
        return new Promise((resolve) => { resolveEmoticon = resolve; });
      });

      const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
      const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };

      const defaultPromise = playback.handlePlaybackRequest(
        new Request("tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fsame", { headers }),
      );
      const emoticonPromise = playback.handlePlaybackRequest(
        new Request("tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fsame&purpose=emoticon", { headers }),
      );

      expect(sidecarInvoke).toHaveBeenCalledTimes(2);
      expect(sidecarInvoke).toHaveBeenCalledWith("fetch_media", { clientId: "alice", url: "mxc://example.org/same" });
      expect(sidecarInvoke).toHaveBeenCalledWith("fetch_emoticon_media", { clientId: "alice", url: "mxc://example.org/same" });

      fromSpy.mockClear();
      const oversizedBase64 = "A".repeat(4 * Math.ceil(MAX_EMOTICON_PLAYBACK_BYTES / 3) + 4);
      resolveEmoticon({ data: oversizedBase64, mimeType: "image/png" });
      const emoticonRes = await emoticonPromise;
      expect(emoticonRes.status).toBe(502);
      expect(fromSpy).not.toHaveBeenCalledWith(oversizedBase64, "base64");

      resolveDefault({ data: pngBytes.toString("base64"), mimeType: "image/png" });
      const defaultRes = await defaultPromise;
      expect(defaultRes.status).toBe(200);
    } finally {
      fromSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("enforces emoticon thumbnail dimension cap (400) and strict raster MIME (415) at the thumbnail protocol boundary", async () => {
    const handleMock = vi.mocked(protocol.handle);
    handleMock.mockClear();
    const svgBase64 = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>").toString("base64");
    const sidecarInvoke = vi.fn().mockResolvedValue({ data: svgBase64, mimeType: "image/png" });

    const thumbnails = new ThumbnailCacheService({
      isTrustedIpcSender: () => true,
      policy: { isDev: false },
      sidecarInvoke,
    });
    thumbnails.registerProtocol();

    const thumbHandler = handleMock.mock.calls.find(([scheme]) => scheme === MEDIA_THUMBNAIL_CACHE_SCHEME)?.[1];
    expect(thumbHandler).toBeTypeOf("function");
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };

    try {
      const tooLargeRes = await thumbHandler!(
        new Request(
          "tungstn-media-cache://thumbnail?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Femoji&width=257&height=128&method=scale&purpose=emoticon",
          { headers },
        ),
      );
      expect(tooLargeRes.status).toBe(400);
      expect(sidecarInvoke).not.toHaveBeenCalled();

      const nonRasterRes = await thumbHandler!(
        new Request(
          "tungstn-media-cache://thumbnail?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fsvgemoji&width=128&height=128&method=scale&purpose=emoticon",
          { headers },
        ),
      );
      expect(nonRasterRes.status).toBe(415);
      expect(nonRasterRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(nonRasterRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
      expect(nonRasterRes.headers.get("Cache-Control")).toBe("no-store");
      expect(sidecarInvoke).toHaveBeenCalledWith("fetch_emoticon_thumbnail", {
        animated: false,
        clientId: "alice",
        height: 128,
        method: "scale",
        url: "mxc://example.org/svgemoji",
        width: 128,
      });

      const cachedRes = await thumbHandler!(
        new Request(
          "tungstn-media-cache://thumbnail?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fsvgemoji&width=128&height=128&method=scale&purpose=emoticon",
          { headers },
        ),
      );
      expect(cachedRes.status).toBe(415);
      expect(sidecarInvoke).toHaveBeenCalledTimes(1);
    } finally {
      await thumbnails.invalidateForClient("alice");
    }
  });

  it("enforces bounded base64 decode and strict raster MIME on read_cached_emoji", async () => {
    const fromSpy = vi.spyOn(Buffer, "from");
    const svgBase64 = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>").toString("base64");
    const oversizedBase64 = "A".repeat(4 * Math.ceil(MAX_EMOTICON_PLAYBACK_BYTES / 3) + 4);
    const sidecarInvoke = vi.fn()
      .mockResolvedValueOnce({ data: svgBase64 })
      .mockResolvedValueOnce({ data: oversizedBase64 });

    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const params = new URLSearchParams({
      clientId: "alice",
      roomId: "!room:example.org",
      sha256: `base64:${"A".repeat(43)}=`,
    });
    const url = `tungstn-media-playback://emoji?${params.toString()}`;
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };

    try {
      const svgRes = await playback.handlePlaybackRequest(new Request(url, { headers }));
      expect(svgRes.status).toBe(415);
      expect(svgRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(svgRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");

      fromSpy.mockClear();
      const oversizedRes = await playback.handlePlaybackRequest(new Request(url, { headers }));
      expect(oversizedRes.status).toBe(415);
      expect(fromSpy).not.toHaveBeenCalledWith(oversizedBase64, "base64");
    } finally {
      fromSpy.mockRestore();
    }
  });

  it("caps concurrent in-flight emoticon fetches without blocking coalesced emoticons or default playback", async () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const resolvers: Array<() => void> = [];
    const sidecarInvoke = vi.fn((command: string) => {
      if (command === "fetch_media") {
        return Promise.resolve({ data: pngBase64, mimeType: "image/png" });
      }
      return new Promise<{ data: string; mimeType: string }>((resolve) => {
        resolvers.push(() => resolve({ data: pngBase64, mimeType: "image/png" }));
      });
    });

    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };
    const emoticonUrl = (id: number) =>
      `tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Femoji_${id}&purpose=emoticon`;

    const pending: Array<Promise<Response>> = [];
    for (let index = 0; index < MAX_CONCURRENT_EMOTICON_INFLIGHT; index += 1) {
      pending.push(playback.handlePlaybackRequest(new Request(emoticonUrl(index), { headers })));
    }
    expect(sidecarInvoke).toHaveBeenCalledTimes(MAX_CONCURRENT_EMOTICON_INFLIGHT);

    // Distinct emoticon beyond cap gets 429 with Retry-After and does not invoke sidecar.
    const throttled = await playback.handlePlaybackRequest(
      new Request(emoticonUrl(MAX_CONCURRENT_EMOTICON_INFLIGHT), { headers }),
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toBe("1");
    expect(throttled.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(sidecarInvoke).toHaveBeenCalledTimes(MAX_CONCURRENT_EMOTICON_INFLIGHT);

    // Coalescing onto an already in-flight emoticon still succeeds without triggering 429.
    const coalescedPromise = playback.handlePlaybackRequest(new Request(emoticonUrl(0), { headers }));
    expect(sidecarInvoke).toHaveBeenCalledTimes(MAX_CONCURRENT_EMOTICON_INFLIGHT);

    // Default playback is completely unaffected by the emoticon concurrency cap.
    const defaultRes = await playback.handlePlaybackRequest(
      new Request("tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fvideo", { headers }),
    );
    expect(defaultRes.status).toBe(200);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_media", {
      clientId: "alice",
      url: "mxc://example.org/video",
    });

    // Releasing one slot allows the previously throttled emoticon to succeed (not negatively cached).
    resolvers[0]!();
    const [firstRes, coalescedRes] = await Promise.all([pending[0]!, coalescedPromise]);
    expect(firstRes.status).toBe(200);
    expect(coalescedRes.status).toBe(200);

    const retryPromise = playback.handlePlaybackRequest(
      new Request(emoticonUrl(MAX_CONCURRENT_EMOTICON_INFLIGHT), { headers }),
    );
    for (let index = 1; index < resolvers.length; index += 1) {
      resolvers[index]!();
    }
    const retryRes = await retryPromise;
    expect(retryRes.status).toBe(200);
    await Promise.all(pending.slice(1));
  });

  it("streams 206 Range chunks, clamps windows to 2 MiB, supports >64 MiB and suffix seeks, and forwards If-Range/ETag/Last-Modified", async () => {
    const mp4Header = Buffer.concat([
      Buffer.from("\x00\x00\x00\x14ftypisom\x00\x00\x00\x00mp41", "latin1"),
      Buffer.alloc(1004, 0x22),
    ]);
    const bigOffset = 100 * 1024 * 1024; // 100 MiB (> 64 MiB)
    const bigTotal = 200 * 1024 * 1024; // 200 MiB
    const seekChunk = Buffer.alloc(1024, 0x77);
    const suffixChunk = Buffer.alloc(512, 0x99);
    const smallFile = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

    const sidecarInvoke = vi.fn(async (command: string, args: unknown) => {
      expect(command).toBe("fetch_media_range");
      const req = args as {
        clientId: string;
        url: string;
        start: number;
        maxBytes?: number;
        ifRange?: string;
        headOnly?: boolean;
      };
      if (req.headOnly) {
        return {
          data: "",
          end: null,
          etag: '"etag-200m"',
          lastModified: "Wed, 21 Oct 2015 07:28:00 GMT",
          mimeType: "video/mp4",
          rangeUnsupported: false,
          start: 0,
          status: 200,
          totalSize: bigTotal,
        };
      }
      if (req.url.endsWith("/small")) {
        return {
          data: smallFile.toString("base64"),
          end: null,
          etag: '"small-v1"',
          lastModified: null,
          mimeType: "image/png",
          rangeUnsupported: false,
          start: 0,
          status: 200,
          totalSize: smallFile.byteLength,
        };
      }
      if (req.start === 0) {
        return {
          data: mp4Header.toString("base64"),
          end: mp4Header.byteLength - 1,
          etag: '"etag-200m"',
          lastModified: "Wed, 21 Oct 2015 07:28:00 GMT",
          mimeType: "video/mp4",
          rangeUnsupported: false,
          start: 0,
          status: 206,
          totalSize: bigTotal,
        };
      }
      if (req.start === bigOffset) {
        return {
          data: seekChunk.toString("base64"),
          end: bigOffset + seekChunk.byteLength - 1,
          etag: '"etag-200m"',
          lastModified: "Wed, 21 Oct 2015 07:28:00 GMT",
          mimeType: "text/html",
          rangeUnsupported: false,
          start: bigOffset,
          status: 206,
          totalSize: bigTotal,
        };
      }
      return {
        data: suffixChunk.toString("base64"),
        end: bigTotal - 1,
        etag: '"etag-200m"',
        lastModified: null,
        mimeType: "application/octet-stream",
        rangeUnsupported: false,
        start: bigTotal - suffixChunk.byteLength,
        status: 206,
        totalSize: bigTotal,
      };
    });

    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };
    const videoUrl = "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fbig-mp4&mimeType=video%2Fmp4";

    // 1. Open-ended Range: bytes=0- clamps maxBytes to 2 MiB and sniffs byte-0 MIME.
    const firstRes = await playback.handlePlaybackRequest(
      new Request(videoUrl, { headers: { ...headers, Range: "bytes=0-", "If-Range": '"etag-200m"' } }),
    );
    expect(firstRes.status).toBe(206);
    expect(firstRes.headers.get("Content-Range")).toBe(`bytes 0-${mp4Header.byteLength - 1}/${bigTotal}`);
    expect(firstRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(firstRes.headers.get("Content-Length")).toBe(String(mp4Header.byteLength));
    expect(firstRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(firstRes.headers.get("ETag")).toBe('"etag-200m"');
    expect(firstRes.headers.get("Last-Modified")).toBe("Wed, 21 Oct 2015 07:28:00 GMT");
    expect(firstRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(firstRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(firstRes.headers.get("Cache-Control")).toBe("no-store");
    expect(Buffer.from(await firstRes.arrayBuffer())).toEqual(mp4Header);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_media_range", {
      clientId: "alice",
      headOnly: false,
      ifRange: '"etag-200m"',
      maxBytes: MAX_MEDIA_RANGE_CHUNK_BYTES,
      start: 0,
      url: "mxc://example.org/big-mp4",
    });

    // 2. >64 MiB seek with oversized 10 MiB window clamps to 2 MiB and reuses cached byte-0 sniffed MIME!
    const seekRes = await playback.handlePlaybackRequest(
      new Request(videoUrl, {
        headers: { ...headers, Range: `bytes=${bigOffset}-${bigOffset + 10 * 1024 * 1024}` },
      }),
    );
    expect(seekRes.status).toBe(206);
    expect(seekRes.headers.get("Content-Range")).toBe(
      `bytes ${bigOffset}-${bigOffset + seekChunk.byteLength - 1}/${bigTotal}`,
    );
    expect(seekRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(Buffer.from(await seekRes.arrayBuffer())).toEqual(seekChunk);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_media_range", {
      clientId: "alice",
      headOnly: false,
      maxBytes: MAX_MEDIA_RANGE_CHUNK_BYTES,
      start: bigOffset,
      url: "mxc://example.org/big-mp4",
    });

    // 3. Suffix Range: bytes=-512 resolves totalSize via HEAD then fetches tail bytes.
    const suffixRes = await playback.handlePlaybackRequest(
      new Request(videoUrl, { headers: { ...headers, Range: "bytes=-512" } }),
    );
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get("Content-Range")).toBe(`bytes ${bigTotal - 512}-${bigTotal - 1}/${bigTotal}`);
    expect(suffixRes.headers.get("Content-Type")).toBe("video/mp4");
    expect(Buffer.from(await suffixRes.arrayBuffer())).toEqual(suffixChunk);

    // 4. Upstream 200 full small file response returns 200 with full bytes.
    const smallRes = await playback.handlePlaybackRequest(
      new Request("tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fsmall", {
        headers: { ...headers, Range: "bytes=0-100" },
      }),
    );
    expect(smallRes.status).toBe(200);
    expect(smallRes.headers.get("Content-Type")).toBe("image/png");
    expect(smallRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(smallRes.headers.get("Content-Length")).toBe(String(smallFile.byteLength));
    expect(Buffer.from(await smallRes.arrayBuffer())).toEqual(smallFile);
  });

  it("handles HEAD, 405, malformed and upstream 416, 501 rangeUnsupported, and oversized base64 rejection", async () => {
    const fromSpy = vi.spyOn(Buffer, "from");
    const sidecarInvoke = vi.fn();
    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };
    const url = "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fmovie-mp4&mimeType=video%2Fmp4";

    try {
      // Disallowed HTTP method -> 405 without calling sidecar.
      const postRes = await playback.handlePlaybackRequest(new Request(url, { headers, method: "POST" }));
      expect(postRes.status).toBe(405);
      expect(postRes.headers.get("Allow")).toBe("GET, HEAD");
      expect(sidecarInvoke).not.toHaveBeenCalled();

      // Malformed Range headers -> 416 without calling sidecar.
      for (const badRange of ["", "bytes=-", "bytes=-0", "bytes=10-5", "bytes=0-10, 20-30", "items=0-10", "bytes=99999999999999999999999-"]) {
        const res = await playback.handlePlaybackRequest(
          new Request(url, { headers: { ...headers, Range: badRange } }),
        );
        expect(res.status, badRange).toBe(416);
        expect(res.headers.get("Accept-Ranges")).toBe("bytes");
        expect(res.headers.get("Content-Range")).toBe("bytes */*");
      }
      expect(sidecarInvoke).not.toHaveBeenCalled();

      // HEAD returns 200 with null body, Content-Length, Accept-Ranges, sanitized Content-Type, ETag.
      sidecarInvoke.mockResolvedValueOnce({
        data: "",
        end: null,
        etag: '"head-tag"',
        lastModified: "Thu, 01 Jan 2026 00:00:00 GMT",
        mimeType: "text/html",
        rangeUnsupported: false,
        start: 0,
        status: 200,
        totalSize: 98_765_432,
      });
      const headRes = await playback.handlePlaybackRequest(new Request(url, { headers, method: "HEAD" }));
      expect(headRes.status).toBe(200);
      expect(headRes.body).toBeNull();
      expect(headRes.headers.get("Accept-Ranges")).toBe("bytes");
      expect(headRes.headers.get("Content-Length")).toBe("98765432");
      expect(headRes.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(headRes.headers.get("ETag")).toBe('"head-tag"');
      expect(headRes.headers.get("Last-Modified")).toBe("Thu, 01 Jan 2026 00:00:00 GMT");

      // Upstream 416 -> 416 with upstream totalSize.
      sidecarInvoke.mockResolvedValueOnce({
        data: "",
        end: null,
        etag: null,
        lastModified: null,
        mimeType: "video/mp4",
        rangeUnsupported: false,
        start: 999999,
        status: 416,
        totalSize: 4096,
      });
      const upstream416 = await playback.handlePlaybackRequest(
        new Request(url, { headers: { ...headers, Range: "bytes=999999-1000000" } }),
      );
      expect(upstream416.status).toBe(416);
      expect(upstream416.headers.get("Content-Range")).toBe("bytes */4096");
      expect(upstream416.headers.get("Accept-Ranges")).toBe("bytes");

      // Upstream rangeUnsupported: true -> 501 with Accept-Ranges: none.
      sidecarInvoke.mockResolvedValueOnce({
        data: "",
        end: null,
        etag: null,
        lastModified: null,
        mimeType: "video/mp4",
        rangeUnsupported: true,
        start: 0,
        status: 200,
        totalSize: 100_000_000,
      });
      const unsupportedRes = await playback.handlePlaybackRequest(
        new Request(url, { headers: { ...headers, Range: "bytes=0-1023" } }),
      );
      expect(unsupportedRes.status).toBe(501);
      expect(unsupportedRes.headers.get("Accept-Ranges")).toBe("none");

      // Oversized base64 chunk (> 2 MiB) is rejected before Buffer.from(..., "base64").
      const oversizedBase64 = "A".repeat(4 * Math.ceil(MAX_MEDIA_RANGE_CHUNK_BYTES / 3) + 4);
      sidecarInvoke.mockResolvedValueOnce({
        data: oversizedBase64,
        end: MAX_MEDIA_RANGE_CHUNK_BYTES,
        etag: null,
        lastModified: null,
        mimeType: "video/mp4",
        rangeUnsupported: false,
        start: 0,
        status: 206,
        totalSize: 10_000_000,
      });
      fromSpy.mockClear();
      const oversizedRes = await playback.handlePlaybackRequest(
        new Request(url, { headers: { ...headers, Range: "bytes=0-" } }),
      );
      expect(oversizedRes.status).toBe(502);
      expect(fromSpy).not.toHaveBeenCalledWith(oversizedBase64, "base64");
    } finally {
      fromSpy.mockRestore();
    }
  });

  it("caches byte-0 sniffed MIME (including inert HTML/SVG rejection) across chunks, clears on invalidateForClient, and never coalesces distinct byte ranges", async () => {
    const htmlPolyglot = Buffer.from("<!doctype html><html><script>alert(1)</script></html>");
    const chunk2 = Buffer.from("plain video-like trailing bytes");
    const resolvers = new Map<string, () => void>();
    const sidecarInvoke = vi.fn((command: string, args: unknown) => {
      expect(command).toBe("fetch_media_range");
      const req = args as { start: number; maxBytes: number; headOnly?: boolean; ifRange?: string };
      const key = `${req.start}:${req.maxBytes}:${req.headOnly ? "H" : "G"}:${req.ifRange ?? ""}`;
      return new Promise((resolve) => {
        resolvers.set(key, () => {
          const buf = req.start === 0 ? htmlPolyglot : chunk2;
          resolve({
            data: buf.toString("base64"),
            end: req.start + buf.byteLength - 1,
            etag: null,
            lastModified: null,
            mimeType: "video/mp4",
            rangeUnsupported: false,
            start: req.start,
            status: 206,
            totalSize: 10_000,
          });
        });
      });
    });

    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };
    const url = "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fpolyglot-mp4&mimeType=video%2Fmp4";

    // Identical Range requests coalesce into 1 sidecar call; distinct ranges DO NOT coalesce!
    const r0a = playback.handlePlaybackRequest(new Request(url, { headers: { ...headers, Range: "bytes=0-52" } }));
    const r0b = playback.handlePlaybackRequest(new Request(url, { headers: { ...headers, Range: "bytes=0-52" } }));
    const r1 = playback.handlePlaybackRequest(new Request(url, { headers: { ...headers, Range: "bytes=100-130" } }));
    const r0IfRange = playback.handlePlaybackRequest(
      new Request(url, { headers: { ...headers, Range: "bytes=0-52", "If-Range": '"v2"' } }),
    );
    expect(sidecarInvoke).toHaveBeenCalledTimes(3);

    // Resolve byte-0 first so sniffed inert MIME is cached.
    resolvers.get("0:53:G:")!();
    const [res0a, res0b] = await Promise.all([r0a, r0b]);
    expect(res0a.status).toBe(206);
    expect(res0b.status).toBe(206);
    expect(res0a.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res0b.headers.get("Content-Type")).toBe("application/octet-stream");

    // Chunk 2 reuses the cached inert MIME despite upstream claiming video/mp4.
    resolvers.get("100:31:G:")!();
    resolvers.get('0:53:G:"v2"')!();
    const [res1, res0If] = await Promise.all([r1, r0IfRange]);
    expect(res1.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res0If.headers.get("Content-Type")).toBe("application/octet-stream");

    // invalidateForClient clears the cached sniffed MIME so a fresh session re-evaluates.
    playback.invalidateForClient("alice");
    const afterInvalidation = playback.handlePlaybackRequest(
      new Request(url, { headers: { ...headers, Range: "bytes=200-230" } }),
    );
    resolvers.get("200:31:G:")!();
    const resAfter = await afterInvalidation;
    expect(resAfter.headers.get("Content-Type")).toBe("video/mp4");
  });

  it("keeps non-Range GET, emoticon, animatedOnly, and read_cached_emoji on their existing buffered paths", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const sidecarInvoke = vi.fn().mockResolvedValue({
      data: pngBytes.toString("base64"),
      mimeType: "image/png",
    });
    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };

    // Non-Range GET -> fetch_media (not fetch_media_range)
    const imgRes = await playback.handlePlaybackRequest(
      new Request("tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fphoto-png", { headers }),
    );
    expect(imgRes.status).toBe(200);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_media", {
      clientId: "alice",
      url: "mxc://example.org/photo-png",
    });

    // Emoticon even with Range header -> fetch_emoticon_media
    const emojiRes = await playback.handlePlaybackRequest(
      new Request("tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Femo-png&purpose=emoticon", {
        headers: { ...headers, Range: "bytes=0-3" },
      }),
    );
    expect(emojiRes.status).toBe(206);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_emoticon_media", {
      clientId: "alice",
      url: "mxc://example.org/emo-png",
    });

    // animatedOnly even with Range header -> fetch_media (returns 204 for static PNG)
    const animRes = await playback.handlePlaybackRequest(
      new Request("tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fstatic-png&animatedOnly=true", {
        headers: { ...headers, Range: "bytes=0-3" },
      }),
    );
    expect(animRes.status).toBe(204);
    expect(sidecarInvoke).toHaveBeenLastCalledWith("fetch_media", {
      clientId: "alice",
      url: "mxc://example.org/static-png",
    });
  });

  it("falls back to expectedMimeType on Range GET and HEAD when upstream returns application/octet-stream", async () => {
    const mpegPsBytes = Buffer.concat([Buffer.from([0x00, 0x00, 0x01, 0xba]), Buffer.alloc(60, 0x42)]);
    const sidecarInvoke = vi.fn(async (command: string, rawArgs: unknown) => {
      expect(command).toBe("fetch_media_range");
      const args = rawArgs as { headOnly: boolean; maxBytes: number; start: number };
      if (args.headOnly) {
        return {
          data: "",
          end: null,
          mimeType: "application/octet-stream",
          rangeUnsupported: false,
          start: args.start,
          status: 200,
          totalSize: mpegPsBytes.byteLength,
        };
      }
      const slice = mpegPsBytes.subarray(args.start, args.start + args.maxBytes);
      return {
        data: slice.toString("base64"),
        end: args.start + slice.byteLength - 1,
        mimeType: "application/octet-stream",
        rangeUnsupported: false,
        start: args.start,
        status: 206,
        totalSize: mpegPsBytes.byteLength,
      };
    });

    const playback = new MediaPlaybackProtocolService({ sidecarInvoke, policy: { isDev: false } });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };
    const mpegUrl =
      "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fclip-mpeg&mimeType=video%2Fmpeg";

    const headRes = await playback.handlePlaybackRequest(
      new Request(mpegUrl, { method: "HEAD", headers }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Type")).toBe("video/mpeg");

    const suffixHeadRes = await playback.handlePlaybackRequest(
      new Request(mpegUrl, { method: "HEAD", headers: { ...headers, Range: "bytes=-16" } }),
    );
    expect(suffixHeadRes.status).toBe(206);
    expect(suffixHeadRes.headers.get("Content-Type")).toBe("video/mpeg");

    const range0Res = await playback.handlePlaybackRequest(
      new Request(mpegUrl, { headers: { ...headers, Range: "bytes=0-15" } }),
    );
    expect(range0Res.status).toBe(206);
    expect(range0Res.headers.get("Content-Type")).toBe("video/mpeg");

    const rangeMidRes = await playback.handlePlaybackRequest(
      new Request(mpegUrl, { headers: { ...headers, Range: "bytes=16-31" } }),
    );
    expect(rangeMidRes.status).toBe(206);
    expect(rangeMidRes.headers.get("Content-Type")).toBe("video/mpeg");

    // Unsafe expectedMimeType (e.g. text/html) still stays downgraded to application/octet-stream.
    const unsafeUrl =
      "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Funsafe&mimeType=text%2Fhtml";
    const unsafeRes = await playback.handlePlaybackRequest(
      new Request(unsafeUrl, { headers: { ...headers, Range: "bytes=0-15" } }),
    );
    expect(unsafeRes.status).toBe(206);
    expect(unsafeRes.headers.get("Content-Type")).toBe("application/octet-stream");
  });

  it("bounds fetch_media_range concurrency globally and per client, returns 503 on queue overflow, and honors request.signal aborts without leaking slots", async () => {
    expect(MAX_CONCURRENT_RANGE_INFLIGHT).toBe(8);
    expect(MAX_CONCURRENT_RANGE_PER_CLIENT).toBe(4);
    expect(MAX_QUEUED_RANGE_WAITERS).toBe(32);

    const chunk = Buffer.from("0123456789abcdef");
    const pendingRpc = new Map<string, () => void>();
    const sidecarInvoke = vi.fn((command: string, rawArgs: unknown) => {
      expect(command).toBe("fetch_media_range");
      const args = rawArgs as { clientId: string; headOnly?: boolean; start: number; url: string };
      const key = `${args.clientId}:${args.url}:${args.start}:${args.headOnly ? "H" : "G"}`;
      return new Promise((resolve) => {
        pendingRpc.set(key, () => {
          resolve({
            data: args.headOnly ? "" : chunk.toString("base64"),
            end: args.headOnly ? null : args.start + chunk.byteLength - 1,
            etag: null,
            lastModified: null,
            mimeType: "video/mp4",
            rangeUnsupported: false,
            start: args.start,
            status: args.headOnly ? 200 : 206,
            totalSize: 100_000,
          });
        });
      });
    });

    const playback = new MediaPlaybackProtocolService({
      maxConcurrentRangeInFlight: 3,
      maxConcurrentRangePerClient: 2,
      maxQueuedRangeWaiters: 2,
      policy: { isDev: false },
      sidecarInvoke,
    });
    const headers = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };
    const makeRangeReq = (clientId: string, id: string, start: number, signal?: AbortSignal) =>
      new Request(
        `tungstn-media-playback://media?clientId=${encodeURIComponent(clientId)}&source=${encodeURIComponent(`mxc://example.org/${id}`)}&mimeType=video%2Fmp4`,
        {
          headers: { ...headers, Range: `bytes=${start}-${start + chunk.byteLength - 1}` },
          ...(signal ? { signal } : {}),
        },
      );

    // 1. Pre-aborted signal returns 499 immediately with 0 sidecar calls.
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortRes = await playback.handlePlaybackRequest(
      makeRangeReq("alice", "pre", 0, preAborted.signal),
    );
    expect(preAbortRes.status).toBe(499);
    expect(sidecarInvoke).not.toHaveBeenCalled();

    // 2. Per-client cap (2): Alice's 3rd distinct range queues, while identical range coalesces without consuming a slot.
    const a1 = playback.handlePlaybackRequest(makeRangeReq("alice", "v1", 0));
    const a1Coalesced = playback.handlePlaybackRequest(makeRangeReq("alice", "v1", 0));
    const a2 = playback.handlePlaybackRequest(makeRangeReq("alice", "v1", 100));
    const a3Abort = new AbortController();
    const a3Queued = playback.handlePlaybackRequest(makeRangeReq("alice", "v1", 200, a3Abort.signal));
    expect(sidecarInvoke).toHaveBeenCalledTimes(2);

    // 3. Global cap (3): Bob takes the 3rd global slot; Charlie takes the 2nd waiter queue slot (queue now full: 2/2).
    const b1 = playback.handlePlaybackRequest(makeRangeReq("bob", "v2", 0));
    expect(sidecarInvoke).toHaveBeenCalledTimes(3);
    const c1Queued = playback.handlePlaybackRequest(makeRangeReq("charlie", "v3", 0));
    expect(sidecarInvoke).toHaveBeenCalledTimes(3);

    // 4. Queue full (2/2) -> 503 Service Unavailable with Retry-After and security headers.
    const overflowRes = await playback.handlePlaybackRequest(makeRangeReq("dave", "v4", 0));
    expect(overflowRes.status).toBe(503);
    expect(overflowRes.headers.get("Retry-After")).toBe("1");
    expect(overflowRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(sidecarInvoke).toHaveBeenCalledTimes(3);

    // 5. Aborting queued waiter a3 promptly returns 499, frees its waiter slot, and never dispatches to sidecar!
    a3Abort.abort();
    const a3Res = await a3Queued;
    expect(a3Res.status).toBe(499);
    expect(pendingRpc.has("alice:mxc://example.org/v1:200:G")).toBe(false);

    // Queue now has room again (1/2): Dave can queue cleanly.
    const d1Queued = playback.handlePlaybackRequest(makeRangeReq("dave", "v4", 0));
    expect(sidecarInvoke).toHaveBeenCalledTimes(3);

    // 6. Completing Bob's active slot dispatches Charlie next (fair scheduling even when Alice is at per-client cap).
    pendingRpc.get("bob:mxc://example.org/v2:0:G")!();
    expect((await b1).status).toBe(206);
    await vi.waitFor(() => expect(pendingRpc.has("charlie:mxc://example.org/v3:0:G")).toBe(true));

    // Finish remaining active & queued fetches cleanly.
    pendingRpc.get("alice:mxc://example.org/v1:0:G")!();
    pendingRpc.get("alice:mxc://example.org/v1:100:G")!();
    await vi.waitFor(() => expect(pendingRpc.has("dave:mxc://example.org/v4:0:G")).toBe(true));
    pendingRpc.get("charlie:mxc://example.org/v3:0:G")!();
    pendingRpc.get("dave:mxc://example.org/v4:0:G")!();

    const settled = await Promise.all([a1, a1Coalesced, a2, c1Queued, d1Queued]);
    expect(settled.every((res) => res.status === 206)).toBe(true);

    // 7. Suffix range aborted between HEAD and GET returns 499 without issuing GET.
    const suffixAbort = new AbortController();
    const suffixReq = new Request(
      "tungstn-media-playback://media?clientId=alice&source=mxc%3A%2F%2Fexample.org%2Fsuffix-abort",
      {
        headers: { ...headers, Range: "bytes=-16" },
        signal: suffixAbort.signal,
      },
    );
    const suffixPromise = playback.handlePlaybackRequest(suffixReq);
    await vi.waitFor(() => expect(pendingRpc.has("alice:mxc://example.org/suffix-abort:0:H")).toBe(true));
    suffixAbort.abort();
    pendingRpc.get("alice:mxc://example.org/suffix-abort:0:H")!();
    const suffixRes = await suffixPromise;
    expect(suffixRes.status).toBe(499);
    expect(pendingRpc.has("alice:mxc://example.org/suffix-abort:99984:G")).toBe(false);
  });
});
