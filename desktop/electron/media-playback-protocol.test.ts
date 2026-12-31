import { describe, expect, it, vi } from "vitest";
import { protocol } from "electron";
import { MEDIA_DOWNLOAD_SCHEME, MediaDownloadService } from "./media-downloads";
import {
  MAX_CONCURRENT_EMOTICON_INFLIGHT,
  MAX_EMOTICON_PLAYBACK_BYTES,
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
});
