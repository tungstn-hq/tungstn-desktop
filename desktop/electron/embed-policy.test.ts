import { describe, expect, it, vi } from "vitest";
import type {
  App,
  BrowserWindow,
  OnBeforeSendHeadersListenerDetails,
  OnHeadersReceivedListenerDetails,
  Session,
  WebContents,
  WebFrameMain,
} from "electron";
import {
  EMBED_SUBFRAME_CSP,
  EMBED_SUBFRAME_PERMISSIONS_POLICY,
  EMBED_SUBFRAME_REFERRER_POLICY,
  SOUNDCLOUD_EMBED_ORIGIN,
  SPOTIFY_EMBED_ORIGIN,
  VIMEO_EMBED_ORIGIN,
  YOUTUBE_EMBED_ORIGIN,
  YOUTUBE_EMBED_REFERER,
  clearThirdPartySessionData,
  configureSessionPrivacyUserAgent,
  deleteHeadersCaseInsensitive,
  isAllowedEmbedUrl,
  isAllowedSoundCloudEmbedUrl,
  isAllowedSpotifyEmbedUrl,
  isAllowedVimeoEmbedUrl,
  isAllowedYouTubeEmbedSubframeRequest,
  isAllowedYouTubeEmbedUrl,
  isInternalAppReferer,
  registerEmbedNetworkPolicy,
  sanitizeSessionUserAgent,
  setHeaderCaseInsensitive,
} from "./embed-policy";

type BeforeSendHeadersListener = (
  details: OnBeforeSendHeadersListenerDetails,
  callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
) => void;

type HeadersReceivedListener = (
  details: OnHeadersReceivedListenerDetails,
  callback: (response: { cancel?: boolean; responseHeaders?: Record<string, string[]> }) => void,
) => void;

function createFrame(overrides: Partial<Record<"url" | "parent" | "detached" | "isDestroyed", unknown>> = {}): WebFrameMain {
  return {
    url: "tungstn-app://renderer/index.html",
    parent: null,
    detached: false,
    isDestroyed: () => false,
    ...overrides,
  } as unknown as WebFrameMain;
}

function createWindowFixture(mainUrl: string) {
  const mainFrame = createFrame({ url: mainUrl, parent: null });
  const webContents = {
    id: 10,
    mainFrame,
    isDestroyed: () => false,
  } as unknown as WebContents;
  const mainWindow = {
    webContents,
    isDestroyed: () => false,
  } as unknown as BrowserWindow;
  const directChildFrame = createFrame({
    url: `${YOUTUBE_EMBED_ORIGIN}/embed/6RJEHblc0Nk`,
    parent: mainFrame,
  });
  return { mainWindow, webContents, mainFrame, directChildFrame };
}

function createMockSession() {
  let beforeSendListener: BeforeSendHeadersListener | null = null;
  let headersReceivedListener: HeadersReceivedListener | null = null;
  const onBeforeSendHeaders = vi.fn((_filter: { urls: string[] }, listener: BeforeSendHeadersListener) => {
    beforeSendListener = listener;
  });
  const onHeadersReceived = vi.fn((_filter: { urls: string[] }, listener: HeadersReceivedListener) => {
    headersReceivedListener = listener;
  });
  const getUserAgent = vi.fn();
  const setUserAgent = vi.fn();
  const clearData = vi.fn(async () => {});

  const session = {
    webRequest: {
      onBeforeSendHeaders,
      onHeadersReceived,
    },
    getUserAgent,
    setUserAgent,
    clearData,
  } as unknown as Session;

  return {
    session,
    onBeforeSendHeaders,
    onHeadersReceived,
    getUserAgent,
    setUserAgent,
    clearData,
    getBeforeSendListener: () => beforeSendListener!,
    getHeadersReceivedListener: () => headersReceivedListener!,
  };
}

describe("embed-policy", () => {
  describe("isAllowedYouTubeEmbedUrl, isAllowedVimeoEmbedUrl, and isAllowedEmbedUrl", () => {
    it("accepts valid youtube-nocookie embed URLs with allowed parameters", () => {
      for (const validUrl of [
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?autoplay=1&rel=0&modestbranding=1",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?autoplay=1&rel=0&modestbranding=1&start=740",
        "https://www.youtube-nocookie.com/embed/ab_CD-01239?autoplay=0&rel=1&modestbranding=0&start=1",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?start=9999999",
      ]) {
        expect(isAllowedYouTubeEmbedUrl(validUrl), validUrl).toBe(true);
        expect(isAllowedEmbedUrl(validUrl), validUrl).toBe(true);
      }
    });

    it("rejects wrong origins, schemes, ports, trailing dots, whitespace, backslashes, credentials, paths, fragments, and query parameters for YouTube", () => {
      const oversizedQuery = `?${"autoplay=1&".repeat(30)}rel=0`;
      expect(oversizedQuery.length).toBeGreaterThan(256);

      for (const invalidUrl of [
        "",
        "not-a-url",
        "https://www.youtube.com/embed/6RJEHblc0Nk",
        "http://www.youtube-nocookie.com/embed/6RJEHblc0Nk",
        "https://www.youtube-nocookie.com:443/embed/6RJEHblc0Nk",
        "https://www.youtube-nocookie.com:444/embed/6RJEHblc0Nk",
        "https://www.youtube-nocookie.com./embed/6RJEHblc0Nk",
        "https://user:pass@www.youtube-nocookie.com/embed/6RJEHblc0Nk",
        "https://@www.youtube-nocookie.com/embed/6RJEHblc0Nk",
        " https://www.youtube-nocookie.com/embed/6RJEHblc0Nk",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk\n",
        "https://www.youtube-nocookie.com\\embed/6RJEHblc0Nk",
        "https://www.youtube-nocookie.com.evil.org/embed/6RJEHblc0Nk",
        "https://www.youtube-nocookie.com/watch?v=6RJEHblc0Nk",
        "https://www.youtube-nocookie.com/signin",
        "https://www.youtube-nocookie.com/embed/short",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk12",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk/extra",
        "https://www.youtube-nocookie.com/embed/../watch",
        "https://www.youtube-nocookie.com/embed/%2e%2e/watch",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk#fragment",
        `https://www.youtube-nocookie.com/embed/6RJEHblc0Nk${oversizedQuery}`,
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?enablejsapi=1",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?origin=https://evil.org",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?widget_referrer=https://evil.org",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?list=PL12345",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?start=0",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?start=10000000",
        "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk?autoplay=1&autoplay=0",
      ]) {
        expect(isAllowedYouTubeEmbedUrl(invalidUrl), invalidUrl).toBe(false);
        expect(isAllowedEmbedUrl(invalidUrl), invalidUrl).toBe(false);
      }
    });

    it("accepts valid Vimeo player URLs with mandatory dnt=1 and rejects malformed/Tier-2 URLs", () => {
      for (const validUrl of [
        `${VIMEO_EMBED_ORIGIN}/video/76979871?autoplay=1&dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/76979871?h=abcdef0123456789&autoplay=1&dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/1?dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/1234567890123456?autoplay=0&dnt=1`,
      ]) {
        expect(isAllowedVimeoEmbedUrl(validUrl), validUrl).toBe(true);
        expect(isAllowedEmbedUrl(validUrl), validUrl).toBe(true);
      }

      for (const invalidUrl of [
        `${VIMEO_EMBED_ORIGIN}/video/76979871`,
        `${VIMEO_EMBED_ORIGIN}/video/76979871?autoplay=1`,
        `${VIMEO_EMBED_ORIGIN}/video/76979871?dnt=0`,
        `${VIMEO_EMBED_ORIGIN}/video/76979871?dnt=1&dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/076979871?dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/12345678901234567?dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/76979871?h=nothex&dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/76979871?h=${"a".repeat(33)}&dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/76979871?app_id=122963&dnt=1`,
        `${VIMEO_EMBED_ORIGIN}/video/76979871?dnt=1#frag`,
        "https://player.vimeo.com./video/76979871?dnt=1",
        "https://player.vimeo.com:443/video/76979871?dnt=1",
        "https://vimeo.com/76979871?dnt=1",
        "https://www.tiktok.com/embed/v2/7123456789012345678",
      ]) {
        expect(isAllowedVimeoEmbedUrl(invalidUrl), invalidUrl).toBe(false);
        expect(isAllowedEmbedUrl(invalidUrl), invalidUrl).toBe(false);
      }
    });

    it("accepts valid Spotify and SoundCloud embed URLs and rejects smuggling or malformed shapes", () => {
      for (const validSpotify of [
        `${SPOTIFY_EMBED_ORIGIN}/embed/track/4cOdK2wGLETKBW3PvgPWqT`,
        `${SPOTIFY_EMBED_ORIGIN}/embed/album/1DFixLWuPkv3KT3TnV35m3`,
        `${SPOTIFY_EMBED_ORIGIN}/embed/playlist/37i9dQZF1DXcBWIGoYBM5M`,
        `${SPOTIFY_EMBED_ORIGIN}/embed/episode/7makk4oTQel546B0PZlDM5`,
        `${SPOTIFY_EMBED_ORIGIN}/embed/show/4rOoJ6Egrf8K2IrywzwOMk`,
        `${SPOTIFY_EMBED_ORIGIN}/embed/artist/0OdUWJ0sBjDrqHygGUXeCF`,
      ]) {
        expect(isAllowedSpotifyEmbedUrl(validSpotify), validSpotify).toBe(true);
        expect(isAllowedEmbedUrl(validSpotify), validSpotify).toBe(true);
      }

      for (const invalidSpotify of [
        `${SPOTIFY_EMBED_ORIGIN}/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=oembed`,
        `${SPOTIFY_EMBED_ORIGIN}/embed-podcast/episode/7makk4oTQel546B0PZlDM5`,
        `${SPOTIFY_EMBED_ORIGIN}/embed/user/alice`,
        `${SPOTIFY_EMBED_ORIGIN}/track/4cOdK2wGLETKBW3PvgPWqT`,
        `${SPOTIFY_EMBED_ORIGIN}/embed/track/4cOdK2wGLETKBW3PvgPWqT#frag`,
        "https://open.spotify.com:443/embed/track/4cOdK2wGLETKBW3PvgPWqT",
      ]) {
        expect(isAllowedSpotifyEmbedUrl(invalidSpotify), invalidSpotify).toBe(false);
        expect(isAllowedEmbedUrl(invalidSpotify), invalidSpotify).toBe(false);
      }

      for (const validSoundCloud of [
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&auto_play=true&visual=true`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Fplaylists%2F123456%3Fsecret_token%3Ds-AbCd_123&auto_play=true&visual=true&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false`,
      ]) {
        expect(isAllowedSoundCloudEmbedUrl(validSoundCloud), validSoundCloud).toBe(true);
        expect(isAllowedEmbedUrl(validSoundCloud), validSoundCloud).toBe(true);
      }

      for (const invalidSoundCloud of [
        `${SOUNDCLOUD_EMBED_ORIGIN}/player?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=http%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fevil.example%2Ftracks%2F293`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fsoundcloud.com%2Fartist%2Ftrack`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Fusers%2F293`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fevil%3D1`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&evil=1`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&auto_play=1`,
      ]) {
        expect(isAllowedSoundCloudEmbedUrl(invalidSoundCloud), invalidSoundCloud).toBe(false);
        expect(isAllowedEmbedUrl(invalidSoundCloud), invalidSoundCloud).toBe(false);
      }
    });
  });

  describe("case-insensitive header helpers and internal referer detection", () => {
    it("deletes and sets headers case-insensitively without mutating inputs", () => {
      const original = {
        Cookie: "sid=abc",
        "sec-ch-ua-full-version-list": '"Chromium";v="152.0.7977.54"',
        "Sec-CH-UA": '"Chromium";v="152"',
      };
      const deleted = deleteHeadersCaseInsensitive(original, new Set(["cookie", "sec-ch-ua-full-version-list"]));
      expect(deleted.changed).toBe(true);
      expect(deleted.headers).toEqual({ "Sec-CH-UA": '"Chromium";v="152"' });
      expect(original).toEqual({
        Cookie: "sid=abc",
        "sec-ch-ua-full-version-list": '"Chromium";v="152.0.7977.54"',
        "Sec-CH-UA": '"Chromium";v="152"',
      });

      const dupReferer = {
        referer: "http://localhost:5173/",
        ReFeReR: "tungstn-app://renderer/",
        Accept: "text/html",
      };
      const updated = setHeaderCaseInsensitive(dupReferer, "Referer", YOUTUBE_EMBED_REFERER);
      expect(updated).toEqual({ Accept: "text/html", Referer: YOUTUBE_EMBED_REFERER });
      expect(Object.keys(updated).filter(key => key.toLowerCase() === "referer")).toEqual(["Referer"]);
      expect(dupReferer.referer).toBe("http://localhost:5173/");
    });

    it("identifies internal app referers accurately", () => {
      expect(isInternalAppReferer("tungstn-app://renderer/index.html")).toBe(true);
      expect(isInternalAppReferer("http://localhost:5173/")).toBe(true);
      expect(isInternalAppReferer("http://localhost:51730/")).toBe(false);
      expect(isInternalAppReferer("https://tungstn.io/")).toBe(false);
      expect(isInternalAppReferer("")).toBe(false);
    });
  });

  describe("inverted onBeforeSendHeaders across all HTTP(S) and WebSocket origins", () => {
    it("registers on http(s) and ws(s) filters and fast-paths only trusted main-frame requests", () => {
      const policy = { isDev: true };
      const { mainWindow, webContents, mainFrame, directChildFrame } = createWindowFixture("http://localhost:5173/");
      const mock = createMockSession();

      registerEmbedNetworkPolicy(mock.session, () => mainWindow, policy);

      expect(mock.onBeforeSendHeaders).toHaveBeenCalledOnce();
      expect(mock.onBeforeSendHeaders.mock.calls[0]![0]).toEqual({
        urls: ["https://*/*", "http://*/*", "wss://*/*", "ws://*/*"],
      });
      expect(mock.onHeadersReceived.mock.calls[0]![0]).toEqual({
        urls: ["https://*/*", "http://*/*", "wss://*/*", "ws://*/*"],
      });

      // Trusted main-frame subresource -> fast-path untouched.
      const mainCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 1,
          url: "http://localhost:5173/src/main.tsx",
          method: "GET",
          resourceType: "script",
          webContents,
          webContentsId: webContents.id,
          frame: mainFrame,
          referrer: "http://localhost:5173/",
          timestamp: Date.now(),
          requestHeaders: { Cookie: "dev=1", "Accept-Language": "de-DE" },
        },
        mainCb,
      );
      expect(mainCb).toHaveBeenCalledExactlyOnceWith({});

      // Any non-main-frame request (even arbitrary third-party CDN) strips cookies/client-hints/internal Referer.
      const cdnCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 2,
          url: "https://f.vimeocdn.com/p/4.0.0/js/player.js",
          method: "GET",
          resourceType: "script",
          webContents,
          webContentsId: webContents.id,
          frame: directChildFrame,
          referrer: "",
          timestamp: Date.now(),
          requestHeaders: {
            Cookie: "vuid=track",
            "X-Client-Data": "track",
            "Sec-CH-UA": '"Chromium";v="152"',
            "Sec-CH-UA-Mobile": "?0",
            "Sec-CH-UA-Platform": '"macOS"',
            "Sec-CH-UA-Model": '"Mac16,1"',
            "Sec-CH-UA-Custom-Future": '"1"',
            "Sec-CH-Prefers-Color-Scheme": "dark",
            "Sec-CH-Prefers-Reduced-Motion": "reduce",
            "Sec-CH-Viewport-Width": "1440",
            "Sec-CH-DPR": "2",
            "Sec-CH-Device-Memory": "8",
            "Device-Memory": "8",
            DPR: "2",
            "Viewport-Width": "1440",
            Width: "960",
            RTT: "50",
            Downlink: "10",
            ECT: "4g",
            "Save-Data": "on",
            Referer: "http://localhost:5173/",
            "Accept-Language": "fr-FR",
          },
        },
        cdnCb,
      );
      const cdnHeaders = cdnCb.mock.calls[0]![0].requestHeaders as Record<string, string>;
      expect(cdnHeaders.Cookie).toBeUndefined();
      expect(cdnHeaders["X-Client-Data"]).toBeUndefined();
      expect(cdnHeaders["Sec-CH-UA-Model"]).toBeUndefined();
      expect(cdnHeaders["Sec-CH-UA-Custom-Future"]).toBeUndefined();
      expect(cdnHeaders["Sec-CH-Prefers-Color-Scheme"]).toBeUndefined();
      expect(cdnHeaders["Sec-CH-Prefers-Reduced-Motion"]).toBeUndefined();
      expect(cdnHeaders["Sec-CH-Viewport-Width"]).toBeUndefined();
      expect(cdnHeaders["Sec-CH-DPR"]).toBeUndefined();
      expect(cdnHeaders["Sec-CH-Device-Memory"]).toBeUndefined();
      expect(cdnHeaders["Device-Memory"]).toBeUndefined();
      expect(cdnHeaders.DPR).toBeUndefined();
      expect(cdnHeaders["Viewport-Width"]).toBeUndefined();
      expect(cdnHeaders.Width).toBeUndefined();
      expect(cdnHeaders.RTT).toBeUndefined();
      expect(cdnHeaders.Downlink).toBeUndefined();
      expect(cdnHeaders.ECT).toBeUndefined();
      expect(cdnHeaders["Save-Data"]).toBeUndefined();
      expect(cdnHeaders["Sec-CH-UA"]).toBe('"Chromium";v="152"');
      expect(cdnHeaders["Sec-CH-UA-Mobile"]).toBe("?0");
      expect(cdnHeaders["Sec-CH-UA-Platform"]).toBe('"macOS"');
      expect(cdnHeaders.Referer).toBeUndefined();
      expect(cdnHeaders["Accept-Language"]).toBe("en-US,en;q=0.9");

      // Trusted main-frame WebSocket (e.g., LiveKit SFU) fast-paths untouched;
      // third-party subframe WebSocket strips cookies/client-hints/internal Referer and Set-Cookie.
      const mainWsCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 3,
          url: "wss://livekit.example.org/rtc",
          method: "GET",
          resourceType: "webSocket",
          webContents,
          webContentsId: webContents.id,
          frame: mainFrame,
          referrer: "",
          timestamp: Date.now(),
          requestHeaders: { Cookie: "lk=1", "Accept-Language": "de-DE" },
        },
        mainWsCb,
      );
      expect(mainWsCb).toHaveBeenCalledExactlyOnceWith({});

      const embedWsCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 4,
          url: "wss://ws.vimeo.com/telemetry",
          method: "GET",
          resourceType: "webSocket",
          webContents,
          webContentsId: webContents.id,
          frame: directChildFrame,
          referrer: "",
          timestamp: Date.now(),
          requestHeaders: {
            Cookie: "vuid=track",
            "X-Client-Data": "track",
            "Sec-CH-UA-Model": '"Mac16,1"',
            Referer: "http://localhost:5173/",
            "Accept-Language": "fr-FR",
          },
        },
        embedWsCb,
      );
      const embedWsHeaders = embedWsCb.mock.calls[0]![0].requestHeaders as Record<string, string>;
      expect(embedWsHeaders.Cookie).toBeUndefined();
      expect(embedWsHeaders["X-Client-Data"]).toBeUndefined();
      expect(embedWsHeaders["Sec-CH-UA-Model"]).toBeUndefined();
      expect(embedWsHeaders.Referer).toBeUndefined();
      expect(embedWsHeaders["Accept-Language"]).toBe("en-US,en;q=0.9");

      const embedWsRespCb = vi.fn();
      mock.getHeadersReceivedListener()(
        {
          id: 5,
          url: "wss://ws.vimeo.com/telemetry",
          method: "GET",
          resourceType: "webSocket",
          webContents,
          webContentsId: webContents.id,
          frame: directChildFrame,
          referrer: "",
          timestamp: Date.now(),
          statusLine: "HTTP/1.1 101 Switching Protocols",
          statusCode: 101,
          responseHeaders: {
            Upgrade: ["websocket"],
            "Set-Cookie": ["vuid=abc; Secure"],
            "Accept-CH": ["Sec-CH-UA-Arch"],
          },
        },
        embedWsRespCb,
      );
      expect(embedWsRespCb).toHaveBeenCalledExactlyOnceWith({
        responseHeaders: { Upgrade: ["websocket"] },
      });
    });

    it("injects Referer https://tungstn.io/ strictly for YouTube subframes and NEVER for Vimeo", () => {
      const policy = { isDev: false };
      const { mainWindow, webContents, mainFrame } = createWindowFixture("tungstn-app://renderer/index.html");
      const mock = createMockSession();
      registerEmbedNetworkPolicy(mock.session, () => mainWindow, policy);

      const ytFrame = createFrame({ url: `${YOUTUBE_EMBED_ORIGIN}/embed/6RJEHblc0Nk`, parent: mainFrame });
      const ytCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 1,
          url: `${YOUTUBE_EMBED_ORIGIN}/embed/6RJEHblc0Nk?autoplay=1&rel=0&modestbranding=1`,
          method: "GET",
          resourceType: "subFrame",
          webContents,
          webContentsId: webContents.id,
          frame: ytFrame,
          referrer: "",
          timestamp: Date.now(),
          requestHeaders: { Referer: "tungstn-app://renderer/index.html", Cookie: "SID=1" },
        },
        ytCb,
      );
      const ytHeaders = ytCb.mock.calls[0]![0].requestHeaders as Record<string, string>;
      expect(ytHeaders.Referer).toBe(YOUTUBE_EMBED_REFERER);
      expect(ytHeaders.Cookie).toBeUndefined();

      const vimeoFrame = createFrame({ url: `${VIMEO_EMBED_ORIGIN}/video/76979871?autoplay=1&dnt=1`, parent: mainFrame });
      const vimeoCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 2,
          url: `${VIMEO_EMBED_ORIGIN}/video/76979871?autoplay=1&dnt=1`,
          method: "GET",
          resourceType: "subFrame",
          webContents,
          webContentsId: webContents.id,
          frame: vimeoFrame,
          referrer: "",
          timestamp: Date.now(),
          requestHeaders: { Referer: "tungstn-app://renderer/index.html", Cookie: "vuid=1" },
        },
        vimeoCb,
      );
      const vimeoHeaders = vimeoCb.mock.calls[0]![0].requestHeaders as Record<string, string>;
      expect(vimeoHeaders.Referer).toBeUndefined();
      expect(vimeoHeaders.Cookie).toBeUndefined();
      expect(vimeoHeaders["Accept-Language"]).toBe("en-US,en;q=0.9");

      for (const nonYouTubeEmbed of [
        `${SPOTIFY_EMBED_ORIGIN}/embed/track/4cOdK2wGLETKBW3PvgPWqT`,
        `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&auto_play=true&visual=true`,
      ]) {
        const frame = createFrame({ url: nonYouTubeEmbed, parent: mainFrame });
        const cb = vi.fn();
        mock.getBeforeSendListener()(
          {
            id: 3,
            url: nonYouTubeEmbed,
            method: "GET",
            resourceType: "subFrame",
            webContents,
            webContentsId: webContents.id,
            frame,
            referrer: "",
            timestamp: Date.now(),
            requestHeaders: { Referer: "tungstn-app://renderer/index.html", Cookie: "sid=1" },
          },
          cb,
        );
        const headers = cb.mock.calls[0]![0].requestHeaders as Record<string, string>;
        expect(headers.Referer, nonYouTubeEmbed).toBeUndefined();
        expect(headers.Cookie, nonYouTubeEmbed).toBeUndefined();
      }

      // Cross-origin subresource requests from embeds scrub path/query/fragment from Referer
      // so Vimeo ?h= and SoundCloud secret_token= never leak to third-party CDNs or analytics.
      const vimeoSubCdnCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 4,
          url: "https://f.vimeocdn.com/p/4.0.0/js/player.js",
          method: "GET",
          resourceType: "script",
          webContents,
          webContentsId: webContents.id,
          frame: vimeoFrame,
          referrer: "",
          timestamp: Date.now(),
          requestHeaders: {
            Referer: "https://player.vimeo.com/video/76979871?h=secretunlisted99&autoplay=1&dnt=1",
          },
        },
        vimeoSubCdnCb,
      );
      expect((vimeoSubCdnCb.mock.calls[0]![0].requestHeaders as Record<string, string>).Referer).toBe(
        "https://player.vimeo.com/",
      );

      // Same-origin subresources keep full Referer intact so embed APIs keep working.
      const vimeoSameOriginCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 5,
          url: "https://player.vimeo.com/video/76979871/config",
          method: "GET",
          resourceType: "xhr",
          webContents,
          webContentsId: webContents.id,
          frame: vimeoFrame,
          referrer: "",
          timestamp: Date.now(),
          requestHeaders: {
            Referer: "https://player.vimeo.com/video/76979871?h=secretunlisted99&autoplay=1&dnt=1",
          },
        },
        vimeoSameOriginCb,
      );
      expect((vimeoSameOriginCb.mock.calls[0]![0].requestHeaders as Record<string, string>).Referer).toBe(
        "https://player.vimeo.com/video/76979871?h=secretunlisted99&autoplay=1&dnt=1",
      );

      const scSubCdnCb = vi.fn();
      mock.getBeforeSendListener()(
        {
          id: 6,
          url: "https://cf-media.sndcdn.com/audio.mp3",
          method: "GET",
          resourceType: "media",
          webContents,
          webContentsId: webContents.id,
          frame: createFrame({
            url: `${SOUNDCLOUD_EMBED_ORIGIN}/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fsecret_token%3Ds-Secret99`,
            parent: mainFrame,
          }),
          referrer: "",
          timestamp: Date.now(),
          requestHeaders: {
            referer: "https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293%3Fsecret_token%3Ds-Secret99&auto_play=true",
          },
        },
        scSubCdnCb,
      );
      expect((scSubCdnCb.mock.calls[0]![0].requestHeaders as Record<string, string>).Referer).toBe(
        "https://w.soundcloud.com/",
      );

      // HTTPS -> HTTP/WS downgrades and non-HTTP(S) referers strip Referer completely.
      for (const [targetUrl, referer] of [
        ["http://cdn.example.org/asset.js", "https://player.vimeo.com/video/76979871?h=secret"],
        ["ws://stream.example.org/socket", "https://w.soundcloud.com/player/?url=secret"],
        ["https://cdn.example.org/asset.js", "file:///etc/passwd"],
      ]) {
        const downgradeCb = vi.fn();
        mock.getBeforeSendListener()(
          {
            id: 7,
            url: targetUrl,
            method: "GET",
            resourceType: "xhr",
            webContents,
            webContentsId: webContents.id,
            frame: vimeoFrame,
            referrer: "",
            timestamp: Date.now(),
            requestHeaders: { Referer: referer },
          },
          downgradeCb,
        );
        expect(
          (downgradeCb.mock.calls[0]![0].requestHeaders as Record<string, string>).Referer,
          `${referer} -> ${targetUrl}`,
        ).toBeUndefined();
      }
    });

    it("rejects non-embed resourceTypes, methods, frames, webContents, and untrusted mainFrames for YouTube referer injection", () => {
      const policy = { isDev: false };
      const { mainWindow, webContents, mainFrame, directChildFrame } = createWindowFixture(
        "tungstn-app://renderer/index.html",
      );
      const validUrl = "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk";

      const baseDetails = {
        url: validUrl,
        method: "GET",
        resourceType: "subFrame" as OnBeforeSendHeadersListenerDetails["resourceType"],
        webContents,
        webContentsId: webContents.id,
        frame: directChildFrame,
      };
      expect(isAllowedYouTubeEmbedSubframeRequest(baseDetails, () => mainWindow, policy)).toBe(true);
      expect(isAllowedYouTubeEmbedSubframeRequest({ ...baseDetails, method: "POST" }, () => mainWindow, policy)).toBe(false);
      expect(isAllowedYouTubeEmbedSubframeRequest({ ...baseDetails, resourceType: "xhr" }, () => mainWindow, policy)).toBe(false);
      expect(isAllowedYouTubeEmbedSubframeRequest({ ...baseDetails, frame: createFrame({ parent: directChildFrame }) }, () => mainWindow, policy)).toBe(false);
      expect(isAllowedYouTubeEmbedSubframeRequest({ ...baseDetails, frame: mainFrame }, () => mainWindow, policy)).toBe(false);
      expect(isAllowedYouTubeEmbedSubframeRequest({ ...baseDetails, frame: null }, () => mainWindow, policy)).toBe(false);
      expect(isAllowedYouTubeEmbedSubframeRequest(baseDetails, () => null, policy)).toBe(false);
    });

    it("fails closed (cancel: true) if header processing throws on non-main-frame requests and registers idempotently", () => {
      const policy = { isDev: false };
      const { mainWindow, webContents } = createWindowFixture("tungstn-app://renderer/index.html");
      const mock = createMockSession();

      registerEmbedNetworkPolicy(mock.session, () => mainWindow, policy);
      registerEmbedNetworkPolicy(mock.session, () => mainWindow, policy);
      expect(mock.onBeforeSendHeaders).toHaveBeenCalledOnce();
      expect(mock.onHeadersReceived).toHaveBeenCalledOnce();

      const throwingHeadersDetails = {
        id: 6,
        url: "https://www.youtube-nocookie.com/embed/6RJEHblc0Nk",
        method: "GET",
        resourceType: "subFrame",
        webContents,
        get requestHeaders() {
          throw new Error("corrupt headers");
        },
      } as unknown as OnBeforeSendHeadersListenerDetails;
      const cb = vi.fn();
      mock.getBeforeSendListener()(throwingHeadersDetails, cb);
      expect(cb).toHaveBeenCalledExactlyOnceWith({ cancel: true });
    });
  });

  describe("inverted onHeadersReceived", () => {
    it("strips Set-Cookie/Accept-CH/Critical-CH/NEL/Report-To/Reporting-Endpoints/Alt-Svc and sets CSP, Referrer-Policy, and Permissions-Policy on subFrame responses", () => {
      const { mainWindow, webContents, directChildFrame } = createWindowFixture("tungstn-app://renderer/index.html");
      const mock = createMockSession();
      registerEmbedNetworkPolicy(mock.session, () => mainWindow, { isDev: false });

      const original = {
        "Content-Type": ["text/html; charset=utf-8"],
        "content-security-policy": ["default-src 'self' https://f.vimeocdn.com"],
        "referrer-policy": ["unsafe-url"],
        "permissions-policy": ["camera=*, microphone=*"],
        "Accept-CH": ["Sec-CH-UA-Arch"],
        "critical-ch": ["Sec-CH-UA-Full-Version-List"],
        "SET-COOKIE": ["YSC=123; Path=/; Secure"],
        NEL: ['{"report_to":"default","max_age":2592000}'],
        "Report-To": ['{"group":"default","endpoints":[{"url":"https://report.example"}]}'],
        "reporting-endpoints": ['default="https://report.example/e"'],
        "Alt-Svc": ['h3=":443"; ma=2592000'],
        "Content-Security-Policy-Report-Only": ["default-src 'self'; report-uri https://report.example/csp"],
      };
      const snapshot = { ...original };
      const callback = vi.fn();

      mock.getHeadersReceivedListener()(
        {
          id: 7,
          url: `${VIMEO_EMBED_ORIGIN}/video/76979871?autoplay=1&dnt=1`,
          method: "GET",
          resourceType: "subFrame",
          webContents,
          webContentsId: webContents.id,
          frame: directChildFrame,
          referrer: "",
          timestamp: Date.now(),
          statusLine: "HTTP/1.1 200 OK",
          statusCode: 200,
          responseHeaders: original,
        },
        callback,
      );

      expect(original).toEqual(snapshot);
      expect(EMBED_SUBFRAME_CSP).toContain("form-action 'none'");
      expect(EMBED_SUBFRAME_PERMISSIONS_POLICY).toContain("camera=()");
      expect(EMBED_SUBFRAME_PERMISSIONS_POLICY).toContain("encrypted-media=()");
      expect(EMBED_SUBFRAME_PERMISSIONS_POLICY).toContain("browsing-topics=()");
      expect(callback).toHaveBeenCalledExactlyOnceWith({
        responseHeaders: {
          "Content-Type": ["text/html; charset=utf-8"],
          "Content-Security-Policy": [
            "default-src 'self' https://f.vimeocdn.com",
            EMBED_SUBFRAME_CSP,
          ],
          "Referrer-Policy": [EMBED_SUBFRAME_REFERRER_POLICY],
          "Permissions-Policy": [EMBED_SUBFRAME_PERMISSIONS_POLICY],
        },
      });
    });

    it("adds restrictive CSP, Referrer-Policy, and Permissions-Policy to subFrame responses even when responseHeaders is missing", () => {
      const { mainWindow } = createWindowFixture("tungstn-app://renderer/index.html");
      const mock = createMockSession();
      registerEmbedNetworkPolicy(mock.session, () => mainWindow, { isDev: false });

      const cb = vi.fn();
      mock.getHeadersReceivedListener()(
        {
          id: 8,
          url: `${YOUTUBE_EMBED_ORIGIN}/embed/6RJEHblc0Nk`,
          method: "GET",
          resourceType: "subFrame",
          referrer: "",
          timestamp: Date.now(),
          statusLine: "HTTP/1.1 200 OK",
          statusCode: 200,
        },
        cb,
      );
      expect(cb).toHaveBeenCalledExactlyOnceWith({
        responseHeaders: {
          "Content-Security-Policy": [EMBED_SUBFRAME_CSP],
          "Referrer-Policy": [EMBED_SUBFRAME_REFERRER_POLICY],
          "Permissions-Policy": [EMBED_SUBFRAME_PERMISSIONS_POLICY],
        },
      });
    });

    it("fast-paths non-subFrame responses with no stripped headers and fails closed on throw", () => {
      const { mainWindow } = createWindowFixture("tungstn-app://renderer/index.html");
      const mock = createMockSession();
      registerEmbedNetworkPolicy(mock.session, () => mainWindow, { isDev: false });

      const cbNoChange = vi.fn();
      mock.getHeadersReceivedListener()(
        {
          id: 9,
          url: "https://f.vimeocdn.com/video.mp4",
          method: "GET",
          resourceType: "media",
          referrer: "",
          timestamp: Date.now(),
          statusLine: "HTTP/1.1 200 OK",
          statusCode: 200,
          responseHeaders: { "Content-Type": ["video/mp4"] },
        },
        cbNoChange,
      );
      expect(cbNoChange).toHaveBeenCalledExactlyOnceWith({});

      const throwingDetails = {
        id: 10,
        url: `${VIMEO_EMBED_ORIGIN}/video/76979871?dnt=1`,
        method: "GET",
        resourceType: "subFrame",
        referrer: "",
        timestamp: Date.now(),
        statusLine: "HTTP/1.1 200 OK",
        statusCode: 200,
        get responseHeaders() {
          throw new Error("corrupt response headers");
        },
      } as unknown as OnHeadersReceivedListenerDetails;
      const cbFail = vi.fn();
      mock.getHeadersReceivedListener()(throwingDetails, cbFail);
      expect(cbFail).toHaveBeenCalledExactlyOnceWith({ cancel: true });
    });
  });

  describe("sanitizeSessionUserAgent, configureSessionPrivacyUserAgent, and clearThirdPartySessionData", () => {
    it("strips app tokens, reduces Chrome and Electron versions to major-only, and preserves OS tokens", () => {
      expect(
        sanitizeSessionUserAgent(
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Tungstn/2026.12.0 Chrome/152.0.7977.54 Electron/45.8.0 Safari/537.36",
          "Tungstn",
        ),
      ).toBe(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Electron/45.0.0 Safari/537.36",
      );

      // Prerelease suffixes and default Electron app names keep the reduced major-only Electron token.
      expect(
        sanitizeSessionUserAgent(
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) tungstn-desktop/2026.12.0 Chrome/152.0.7977.169 Electron/45.8.0-beta.1 Safari/537.36",
          "Electron",
        ),
      ).toBe(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Electron/45.0.0 Safari/537.36",
      );
    });

    it("sets both app.userAgentFallback and 1-arg session.setUserAgent without overriding acceptLanguages", () => {
      const mock = createMockSession();
      mock.getUserAgent.mockReturnValue(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Tungstn/2026.12.0 Chrome/152.0.7977.54 Electron/45.8.0 Safari/537.36",
      );
      const appRef: Pick<App, "getName" | "userAgentFallback"> = {
        getName: () => "Tungstn",
        userAgentFallback: "",
      };

      const cleanUa = configureSessionPrivacyUserAgent(mock.session, appRef);
      const expectedUa =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Electron/45.0.0 Safari/537.36";

      expect(cleanUa).toBe(expectedUa);
      expect(appRef.userAgentFallback).toBe(expectedUa);
      expect(mock.setUserAgent).toHaveBeenCalledExactlyOnceWith(expectedUa);
    });

    it.each([
      { isDev: false, expectedOrigin: "tungstn-app://renderer" },
      { isDev: true, expectedOrigin: "http://localhost:5173" },
    ])("clears third-party data while excluding $expectedOrigin", async ({ isDev, expectedOrigin }) => {
      const mock = createMockSession();
      await clearThirdPartySessionData(mock.session, { isDev });
      expect(mock.clearData).toHaveBeenCalledExactlyOnceWith({
        excludeOrigins: [expectedOrigin],
        originMatchingMode: "origin-in-all-contexts",
        dataTypes: [
          "backgroundFetch",
          "cache",
          "cookies",
          "fileSystems",
          "indexedDB",
          "localStorage",
          "serviceWorkers",
        ],
      });
    });
  });
});
