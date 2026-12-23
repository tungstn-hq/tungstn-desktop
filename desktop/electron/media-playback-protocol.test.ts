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
    } finally {
      warnSpy.mockRestore();
    }
  });
});
