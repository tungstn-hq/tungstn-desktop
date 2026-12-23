import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { BrowserWindow, OnBeforeRequestListenerDetails, Session, WebContents } from "electron";
import {
  allowScreenSharePickerNavigation,
  allowStorageMigrationNavigation,
  isAllowedSessionFrameRequest,
  registerGlobalWebContentsNavigationLock,
  registerScreenSharePickerSessionLock,
  registerSessionNavigationLock,
  registerWindowNavigationGuards,
} from "./window-navigation";
import { clearAuthorizedProtocolRequests, isTrustedProtocolRequest } from "./security";
import { rendererCsp } from "./renderer-csp";

const openExternal = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ shell: { openExternal } }));

describe("application frame policy", () => {
  it("permits the bundled login and download frames and restricts network frames and popups", () => {
    openExternal.mockReset();
    const mainFrame = { url: "http://localhost:5173/#/login" };
    const contents = Object.assign(new EventEmitter(), { mainFrame, setWindowOpenHandler: vi.fn() });
    registerWindowNavigationGuards({ webContents: contents } as unknown as BrowserWindow, { isDev: true });
    const subframe = { parent: mainFrame };
    const navigate = (url: string, name = "will-frame-navigate", frame: unknown = subframe, initiator = mainFrame) => {
      const preventDefault = vi.fn();
      contents.emit(name, { isMainFrame: frame === mainFrame, frame, initiator, url, preventDefault });
      return preventDefault.mock.calls.length;
    };
    for (const url of [
      "http://localhost:5173/login-shader.html",
      "http://localhost:5173/login-shader.html#theme=dark&preset=tungstn",
      "http://localhost:5173/usercontent/index.html#token",
      "https://www.youtube-nocookie.com/embed/marQriyYulo",
      "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1&start=740",
      "https://player.vimeo.com/video/76979871?autoplay=1&dnt=1",
      "https://player.vimeo.com/video/76979871?h=abcdef1234&autoplay=1&dnt=1",
      "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT",
      "https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&auto_play=true&visual=true",
    ]) {
      expect(navigate(url), url).toBe(0);
    }
    const thirdPartyEmbedSubframe = {
      parent: mainFrame,
      url: "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1",
    };
    const blankSubframe = { parent: mainFrame, url: "about:blank" };
    // M-1: third-party embed subframes cannot self-navigate or cross-navigate sibling frames into
    // bundled local documents, and HTTP redirects never target bundled local documents.
    for (const bundledUrl of [
      "http://localhost:5173/login-shader.html",
      "http://localhost:5173/login-shader.html#theme=dark&preset=tungstn",
      "http://localhost:5173/usercontent/index.html#token",
    ]) {
      expect(navigate(bundledUrl, "will-frame-navigate", thirdPartyEmbedSubframe, thirdPartyEmbedSubframe), bundledUrl).toBe(1);
      expect(navigate(bundledUrl, "will-frame-navigate", thirdPartyEmbedSubframe, mainFrame), bundledUrl).toBe(1);
      expect(navigate(bundledUrl, "will-frame-navigate", blankSubframe, thirdPartyEmbedSubframe), bundledUrl).toBe(1);
      expect(navigate(bundledUrl, "will-frame-navigate", blankSubframe, null as unknown as typeof mainFrame), bundledUrl).toBe(1);
      expect(navigate(bundledUrl, "will-redirect", blankSubframe, mainFrame), bundledUrl).toBe(1);
      expect(navigate(bundledUrl, "will-redirect", thirdPartyEmbedSubframe, mainFrame), bundledUrl).toBe(1);
      expect(navigate(bundledUrl, "will-frame-navigate", blankSubframe, mainFrame), bundledUrl).toBe(0);
    }

    const nestedSubframe = { parent: subframe };
    const destroyedSubframe = { parent: mainFrame, isDestroyed: () => true };
    const detachedSubframe = { parent: mainFrame, detached: true };
    const throwingSubframe = {
      get parent() {
        throw new Error("frame disposed");
      },
    };
    for (const name of ["will-frame-navigate", "will-redirect"]) {
      expect(navigate("https://example.org/video", name)).toBe(1);
      expect(navigate("http://localhost:5173/other.html", name)).toBe(1);
      expect(navigate("http://localhost:5173/login-shader.html?theme=dark", name)).toBe(1);
      expect(navigate("https://www.youtube.com/embed/marQriyYulo", name)).toBe(1);
      expect(navigate("https://www.youtube-nocookie.com/watch?v=marQriyYulo", name)).toBe(1);
      expect(navigate("https://player.vimeo.com/video/76979871?autoplay=1", name)).toBe(1);
      expect(navigate("https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=oembed", name)).toBe(1);
      expect(navigate("https://w.soundcloud.com/player/?url=https://evil.example/tracks/1", name)).toBe(1);
      expect(navigate("https://www.tiktok.com/embed/v2/7123456789012345678", name)).toBe(1);
      expect(navigate("https://accounts.google.com/ServiceLogin", name)).toBe(1);
      expect(navigate("https://www.youtube-nocookie.com/embed/marQriyYulo", name, nestedSubframe)).toBe(1);
      expect(navigate("https://player.vimeo.com/video/76979871?autoplay=1&dnt=1", name, nestedSubframe)).toBe(1);
      expect(navigate("https://player.vimeo.com/video/76979871?autoplay=1&dnt=1", name, destroyedSubframe)).toBe(1);
      expect(navigate("https://player.vimeo.com/video/76979871?autoplay=1&dnt=1", name, detachedSubframe)).toBe(1);
      expect(navigate("https://player.vimeo.com/video/76979871?autoplay=1&dnt=1", name, throwingSubframe)).toBe(1);
      expect(navigate("about:srcdoc", name)).toBe(1);
      expect(navigate("about:srcdoc", name, nestedSubframe)).toBe(1);
    }
    expect(contents.setWindowOpenHandler.mock.calls[0]![0]({ url: "https://example.org" })).toEqual({ action: "deny" });
    expect(navigate("https://example.org", "will-frame-navigate", mainFrame, { url: "https://www.youtube.com" })).toBe(1);
    expect(openExternal).not.toHaveBeenCalled();
    expect(navigate("https://example.org", "will-frame-navigate", mainFrame)).toBe(1);
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.org");

    // Failing closed when mainFrame or mainFrame.url throws during frame navigation/redirect.
    const throwingContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
    });
    Object.defineProperty(throwingContents, "mainFrame", {
      get() {
        throw new Error("webContents disposed");
      },
    });
    registerWindowNavigationGuards({ webContents: throwingContents } as unknown as BrowserWindow, { isDev: true });
    for (const name of ["will-frame-navigate", "will-redirect"]) {
      const preventDefault = vi.fn();
      expect(() => {
        throwingContents.emit(name, {
          isMainFrame: false,
          frame: subframe,
          initiator: mainFrame,
          url: "https://www.youtube-nocookie.com/embed/marQriyYulo",
          preventDefault,
        });
      }).not.toThrow();
      expect(preventDefault).toHaveBeenCalledOnce();
    }
  });

  it("blocks programmatic and CDP navigations at the session and webContents layers", () => {
    clearAuthorizedProtocolRequests();
    let beforeRequestHandler: ((
      details: OnBeforeRequestListenerDetails,
      callback: (response: { cancel?: boolean }) => void,
    ) => void) | null = null;
    const onBeforeRequest = vi.fn((listener: (
      details: OnBeforeRequestListenerDetails,
      callback: (response: { cancel?: boolean }) => void,
    ) => void) => {
      beforeRequestHandler = listener;
    });
    const mockSession = { webRequest: { onBeforeRequest } } as unknown as Session;

    let currentUrl = "http://localhost:5173/#/app/room";
    const mainFrame = { url: currentUrl };
    const stop = vi.fn();
    const loadURL = vi.fn(async (url: string) => {
      currentUrl = url;
      mainFrame.url = url;
    });
    const clearHistory = vi.fn();
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      mainFrame,
      session: mockSession,
      setWindowOpenHandler: vi.fn(),
      getURL: () => currentUrl,
      isDestroyed: () => false,
      stop,
      loadURL,
      navigationHistory: { clear: clearHistory },
    });

    registerWindowNavigationGuards({ webContents: contents } as unknown as BrowserWindow, { isDev: true });
    expect(onBeforeRequest).toHaveBeenCalledOnce();
    // Filterless overload: single listener argument so custom schemes are unconditionally intercepted.
    expect(onBeforeRequest.mock.calls[0]).toHaveLength(1);
    expect(typeof onBeforeRequest.mock.calls[0]![0]).toBe("function");
    expect(beforeRequestHandler).not.toBeNull();

    const checkSessionRequest = (
      url: string,
      resourceType: OnBeforeRequestListenerDetails["resourceType"] = "mainFrame",
      frame: unknown = mainFrame,
      referrer = "",
      targetContents: unknown = contents,
    ) => {
      const cb = vi.fn();
      beforeRequestHandler!(
        {
          url,
          method: "GET",
          resourceType,
          webContents: targetContents as WebContents,
          webContentsId: 1,
          frame,
          referrer,
        } as unknown as OnBeforeRequestListenerDetails,
        cb,
      );
      return cb.mock.calls[0]?.[0];
    };

    expect(checkSessionRequest("http://localhost:5173/#/settings")).toEqual({ cancel: false });
    expect(checkSessionRequest("https://example.org/")).toEqual({ cancel: true });
    expect(checkSessionRequest("http://localhost:5173/other.html")).toEqual({ cancel: true });
    // Even in dev mode, the app window mainFrame and third-party subframes cannot navigate to devtools://.
    expect(checkSessionRequest("devtools://devtools/bundled/inspector.html")).toEqual({ cancel: true });
    const devToolsMainFrame = { url: "about:blank" };
    const devToolsWebContents = { id: 2, mainFrame: devToolsMainFrame };
    expect(
      checkSessionRequest("devtools://devtools/bundled/inspector.html", "mainFrame", devToolsMainFrame, "", devToolsWebContents),
    ).toEqual({ cancel: false });
    const loadedDevToolsFrame = { url: "devtools://devtools/bundled/inspector.html" };
    const loadedDevToolsContents = { id: 2, mainFrame: loadedDevToolsFrame };
    expect(
      checkSessionRequest("devtools://devtools/bundled/core/root.js", "script", loadedDevToolsFrame, "", loadedDevToolsContents),
    ).toEqual({ cancel: false });
    // L-1: DevTools main-frame subresources are classified as "devtools" (not shadowed by frame === main)
    // in dev mode and unconditionally blocked in production.
    expect(
      checkSessionRequest("tungstn-app://renderer/assets/bundle.js", "xhr", loadedDevToolsFrame, "", loadedDevToolsContents),
    ).toEqual({ cancel: false });
    expect(
      checkSessionRequest("tungstn-media-cache://thumb?clientId=a", "image", loadedDevToolsFrame, "", loadedDevToolsContents),
    ).toEqual({ cancel: false });
    clearAuthorizedProtocolRequests();
    // In production (isDev: false), devtools:// is unconditionally blocked even on DevTools WebContents.
    expect(
      isAllowedSessionFrameRequest(
        {
          url: "devtools://devtools/bundled/inspector.html",
          resourceType: "mainFrame",
          webContents: devToolsWebContents as unknown as WebContents,
          webContentsId: 2,
          frame: devToolsMainFrame as unknown as OnBeforeRequestListenerDetails["frame"],
        },
        { isDev: false },
      ),
    ).toBe(false);
    expect(
      isAllowedSessionFrameRequest(
        {
          url: "tungstn-app://renderer/assets/bundle.js",
          resourceType: "xhr",
          webContents: loadedDevToolsContents as unknown as WebContents,
          webContentsId: 2,
          frame: loadedDevToolsFrame as unknown as OnBeforeRequestListenerDetails["frame"],
        },
        { isDev: false },
      ),
    ).toBe(false);
    expect(
      isAllowedSessionFrameRequest(
        {
          url: "tungstn-media-cache://thumb?clientId=a",
          resourceType: "image",
          webContents: loadedDevToolsContents as unknown as WebContents,
          webContentsId: 2,
          frame: loadedDevToolsFrame as unknown as OnBeforeRequestListenerDetails["frame"],
        },
        { isDev: false },
      ),
    ).toBe(false);

    const directSubframe = { parent: mainFrame, url: "https://player.vimeo.com/video/76979871?autoplay=1&dnt=1" };
    const blankSubframe = { parent: mainFrame, url: "about:blank" };
    const bundledSubframe = { parent: mainFrame, url: "http://localhost:5173/login-shader.html" };
    const nestedSubframe = { parent: directSubframe };
    expect(checkSessionRequest("devtools://devtools/bundled/inspector.html", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("devtools://devtools/bundled/core/root.js", "xhr", directSubframe)).toEqual({ cancel: true });
    // M-1: Fresh or bundled local subframes may load bundled documents, but a third-party embed
    // subframe cannot navigate itself to login-shader.html or usercontent/index.html or mint a grant.
    expect(checkSessionRequest("http://localhost:5173/login-shader.html", "subFrame", blankSubframe)).toEqual({ cancel: false });
    expect(checkSessionRequest("http://localhost:5173/usercontent/index.html", "subFrame", bundledSubframe)).toEqual({ cancel: false });
    expect(checkSessionRequest("http://localhost:5173/login-shader.html", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("http://localhost:5173/usercontent/index.html", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(
      isAllowedSessionFrameRequest(
        {
          url: "tungstn-app://renderer/usercontent/index.html",
          resourceType: "subFrame",
          webContents: {
            id: 10,
            mainFrame: { url: "tungstn-app://renderer/index.html" },
          } as unknown as WebContents,
          webContentsId: 10,
          frame: {
            parent: { url: "tungstn-app://renderer/index.html" },
            url: "https://www.youtube-nocookie.com/embed/marQriyYulo",
          } as unknown as OnBeforeRequestListenerDetails["frame"],
        },
        { isDev: false },
      ),
    ).toBe(false);
    // Verify with exact parent reference identity in packaged mode too.
    const prodMainFrame = { url: "tungstn-app://renderer/index.html" };
    const prodContents = { id: 11, mainFrame: prodMainFrame } as unknown as WebContents;
    const prodYtSubframe = {
      parent: prodMainFrame,
      url: "https://www.youtube-nocookie.com/embed/marQriyYulo",
    } as unknown as OnBeforeRequestListenerDetails["frame"];
    const prodBlankSubframe = {
      parent: prodMainFrame,
      url: "about:blank",
    } as unknown as OnBeforeRequestListenerDetails["frame"];
    expect(
      isAllowedSessionFrameRequest(
        {
          url: "tungstn-app://renderer/usercontent/index.html",
          resourceType: "subFrame",
          webContents: prodContents,
          webContentsId: 11,
          frame: prodYtSubframe,
        },
        { isDev: false },
      ),
    ).toBe(false);
    expect(
      isAllowedSessionFrameRequest(
        {
          url: "tungstn-app://renderer/login-shader.html",
          resourceType: "subFrame",
          webContents: prodContents,
          webContentsId: 11,
          frame: prodYtSubframe,
        },
        { isDev: false },
      ),
    ).toBe(false);
    expect(
      isAllowedSessionFrameRequest(
        {
          url: "tungstn-app://renderer/usercontent/index.html",
          resourceType: "subFrame",
          webContents: prodContents,
          webContentsId: 11,
          frame: prodBlankSubframe,
        },
        { isDev: false },
      ),
    ).toBe(true);
    expect(
      isTrustedProtocolRequest(
        new Request("tungstn-app://renderer/usercontent/index.html"),
        { isDev: false },
        { sameOriginOnly: true },
      ),
    ).toBe(false);
    expect(checkSessionRequest("https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1", "subFrame", directSubframe)).toEqual({ cancel: false });
    expect(checkSessionRequest("https://player.vimeo.com/video/76979871?autoplay=1&dnt=1", "subFrame", directSubframe)).toEqual({ cancel: false });
    expect(checkSessionRequest("https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT", "subFrame", directSubframe)).toEqual({ cancel: false });
    expect(checkSessionRequest("https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&auto_play=true&visual=true", "subFrame", directSubframe)).toEqual({ cancel: false });
    expect(checkSessionRequest("https://player.vimeo.com/video/76979871?autoplay=1", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("https://example.org/embed", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("https://www.youtube.com/embed/marQriyYulo", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("https://www.youtube-nocookie.com/watch?v=marQriyYulo", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("https://accounts.google.com/ServiceLogin", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("https://www.youtube-nocookie.com/embed/marQriyYulo", "subFrame", nestedSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("about:srcdoc", "subFrame", directSubframe)).toEqual({ cancel: true });
    expect(checkSessionRequest("not a valid url", "xhr", directSubframe)).toEqual({ cancel: true });

    // Third-party subframes and frameless workers (no-referrer or blob: third-party) cannot reach privileged schemes.
    for (const internalUrl of [
      "tungstn-app://renderer/index.html",
      "mxc://example.org/secret",
      "tungstn-media-playback://media?clientId=a&source=mxc://example.org/secret",
      "tungstn-media-cache://thumb?clientId=a",
      "tungstn-media-download://dl/a/key",
    ]) {
      expect(checkSessionRequest(internalUrl, "xhr", directSubframe), internalUrl).toEqual({ cancel: true });
      expect(checkSessionRequest(internalUrl, "xhr", null, ""), `frameless empty ref ${internalUrl}`).toEqual({ cancel: true });
      expect(
        checkSessionRequest(internalUrl, "xhr", null, "blob:https://player.vimeo.com/550e8400-e29b-41d4-a716-446655440000"),
        `frameless blob third-party ${internalUrl}`,
      ).toEqual({ cancel: true });
      // Denied requests must NOT mint an authorization grant for protocol.handle.
      expect(
        isTrustedProtocolRequest(new Request(internalUrl), { isDev: true }, { sameOriginOnly: internalUrl.startsWith("tungstn-app:") }),
        `no grant after deny ${internalUrl}`,
      ).toBe(false);
      // Trusted main-frame request succeeds and mints a single-use grant for protocol.handle.
      expect(checkSessionRequest(internalUrl, "image", mainFrame), internalUrl).toEqual({ cancel: false });
      expect(
        isTrustedProtocolRequest(new Request(internalUrl), { isDev: true }, { sameOriginOnly: internalUrl.startsWith("tungstn-app:") }),
        `single-use grant ${internalUrl}`,
      ).toBe(true);
      expect(
        isTrustedProtocolRequest(new Request(internalUrl), { isDev: true }, { sameOriginOnly: internalUrl.startsWith("tungstn-app:") }),
        `grant consumed ${internalUrl}`,
      ).toBe(false);
    }
    expect(checkSessionRequest("tungstn-app://renderer/assets/shader.js", "script", bundledSubframe)).toEqual({ cancel: false });
    expect(checkSessionRequest("tungstn-media-cache://thumb?clientId=a", "image", bundledSubframe)).toEqual({ cancel: true });
    // Trusted app workers (e.g., AudioWorklet) can load tungstn-app:// modules but never media schemes.
    expect(
      checkSessionRequest("tungstn-app://renderer/chiptune3/libopenmpt.worklet.js", "script", null, "tungstn-app://renderer/chiptune3/chiptune3.worklet.js"),
    ).toEqual({ cancel: false });
    expect(
      checkSessionRequest("tungstn-app://renderer/assets/worker.js", "script", null, "blob:tungstn-app://renderer/550e8400-e29b-41d4-a716-446655440000"),
    ).toEqual({ cancel: false });
    expect(
      checkSessionRequest("tungstn-media-cache://thumb?clientId=a", "xhr", null, "tungstn-app://renderer/chiptune3/chiptune3.worklet.js"),
    ).toEqual({ cancel: true });

    for (const telemetryUrl of [
      "https://fresnel.vimeocdn.com/add/player-stats",
      "https://fresnel.vimeocdn.com./add/player-stats",
      "https://googleads.g.doubleclick.net/pagead/id",
      "https://static.doubleclick.net/instream/ad_status.js",
      "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js",
      "https://eventlogger.soundcloud.com/v1/event",
      "https://eventlogger.soundcloud.com./v1/event",
      "https://promoted.soundcloud.com/track",
      "https://sb.scorecardresearch.com/b",
      "https://www.googletagmanager.com/gtm.js",
      "https://www.google-analytics.com/g/collect",
      "https://pixel.spotify.com/v1/pixel",
      "https://pixel.spotify.com../v1/pixel",
      "https://adeventtracker.spotify.com/v1/track",
      "https://gabo-receiver-service.spotify.com/v1/events",
      "https://log2.spotify.com/v1/log",
      "https://event-reporting.spotify.com/v1/report",
    ]) {
      expect(checkSessionRequest(telemetryUrl, "xhr", directSubframe), telemetryUrl).toEqual({ cancel: true });
      expect(checkSessionRequest(telemetryUrl, "ping", null, "https://player.vimeo.com/video/76979871"), telemetryUrl).toEqual({ cancel: true });
      expect(checkSessionRequest(telemetryUrl, "xhr", null, "blob:https://player.vimeo.com/550e8400-e29b-41d4-a716-446655440000"), telemetryUrl).toEqual({ cancel: true });
      expect(checkSessionRequest(telemetryUrl, "xhr", null, ""), telemetryUrl).toEqual({ cancel: true });
    }
    expect(checkSessionRequest("https://f.vimeocdn.com/p/4.0.0/js/player.js", "script", directSubframe)).toEqual({ cancel: false });
    clearAuthorizedProtocolRequests();

    // onBeforeRequest fails closed when webContents/mainFrame getters throw.
    const throwingCb = vi.fn();
    beforeRequestHandler!(
      {
        url: "https://www.youtube-nocookie.com/embed/marQriyYulo",
        resourceType: "subFrame",
        get webContents() {
          throw new Error("webContents gone");
        },
        frame: directSubframe,
        referrer: "",
      } as unknown as OnBeforeRequestListenerDetails,
      throwingCb,
    );
    expect(throwingCb).toHaveBeenCalledExactlyOnceWith({ cancel: true });

    // Simulate CDP Page.navigate starting a navigation to an external URL.
    contents.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
      url: "https://example.org/",
      frame: mainFrame,
    });
    expect(stop).toHaveBeenCalledOnce();

    // Simulate a non-network navigation (data:/about:blank) committing anyway.
    currentUrl = "about:blank";
    contents.emit("did-navigate", {}, "about:blank");
    expect(clearHistory).toHaveBeenCalledOnce();
    expect(loadURL).toHaveBeenCalledWith("http://localhost:5173/#/app/room");

    // Simulate history.pushState navigating off the app path.
    contents.emit("did-navigate-in-page", {}, "http://localhost:5173/escaped", true);
    expect(loadURL).toHaveBeenLastCalledWith("http://localhost:5173/#/app/room");
  });

  it("blocks and closes unexpected WebContents while allowing DevTools and scoped storage migration", () => {
    const mainContents = Object.assign(new EventEmitter(), {
      id: 1,
      getURL: () => "tungstn-app://renderer/index.html",
      devToolsWebContents: null as WebContents | null,
    });
    const mainWindow = {
      isDestroyed: () => false,
      webContents: mainContents,
    } as unknown as BrowserWindow;

    const rogueContents = Object.assign(new EventEmitter(), {
      id: 99,
      setWindowOpenHandler: vi.fn(),
      getURL: () => "about:blank",
      isDestroyed: () => false,
      stop: vi.fn(),
      close: vi.fn(),
    });
    registerGlobalWebContentsNavigationLock(
      rogueContents as unknown as WebContents,
      { isDev: false },
      () => mainWindow,
    );

    const webviewPrevent = vi.fn();
    rogueContents.emit("will-attach-webview", { preventDefault: webviewPrevent });
    expect(webviewPrevent).toHaveBeenCalledOnce();

    rogueContents.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
      url: "https://example.org/",
    });
    expect(rogueContents.stop).toHaveBeenCalledOnce();
    expect(rogueContents.close).toHaveBeenCalledOnce();

    // In production (isDev: false), rogue WebContents cannot load devtools:// URLs either.
    const prodDevToolsAttempt = Object.assign(new EventEmitter(), {
      id: 98,
      setWindowOpenHandler: vi.fn(),
      getURL: () => "about:blank",
      isDestroyed: () => false,
      stop: vi.fn(),
      close: vi.fn(),
    });
    registerGlobalWebContentsNavigationLock(
      prodDevToolsAttempt as unknown as WebContents,
      { isDev: false },
      () => mainWindow,
    );
    const prodDevToolsPrevent = vi.fn();
    prodDevToolsAttempt.emit("will-navigate", {
      url: "devtools://devtools/bundled/inspector.html",
      preventDefault: prodDevToolsPrevent,
    });
    expect(prodDevToolsPrevent).toHaveBeenCalledOnce();

    // DevTools WebContents is permitted for devtools:// URLs in dev mode.
    const devToolsContents = Object.assign(new EventEmitter(), {
      id: 2,
      setWindowOpenHandler: vi.fn(),
      getURL: () => "devtools://devtools/bundled/inspector.html",
      isDestroyed: () => false,
      stop: vi.fn(),
      close: vi.fn(),
    });
    mainContents.devToolsWebContents = devToolsContents as unknown as WebContents;
    registerGlobalWebContentsNavigationLock(
      devToolsContents as unknown as WebContents,
      { isDev: true },
      () => mainWindow,
    );
    devToolsContents.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
      url: "devtools://devtools/bundled/inspector.html",
    });
    expect(devToolsContents.stop).not.toHaveBeenCalled();
    expect(devToolsContents.close).not.toHaveBeenCalled();

    // Even a detached DevTools WebContents cannot navigate away to non-devtools URLs.
    const detachedDevTools = Object.assign(new EventEmitter(), {
      id: 4,
      setWindowOpenHandler: vi.fn(),
      getURL: () => "devtools://devtools/bundled/inspector.html",
      isDestroyed: () => false,
      stop: vi.fn(),
      close: vi.fn(),
    });
    registerGlobalWebContentsNavigationLock(
      detachedDevTools as unknown as WebContents,
      { isDev: true },
      () => mainWindow,
    );
    const detachedPrevent = vi.fn();
    detachedDevTools.emit("will-navigate", {
      url: "data:text/html,<h1>escaped</h1>",
      preventDefault: detachedPrevent,
    });
    detachedDevTools.emit("did-start-navigation", {
      isMainFrame: true,
      isSameDocument: false,
      url: "data:text/html,<h1>escaped</h1>",
    });
    expect(detachedPrevent).toHaveBeenCalledOnce();
    expect(detachedDevTools.stop).toHaveBeenCalledOnce();
    expect(detachedDevTools.close).toHaveBeenCalledOnce();

    // Ephemeral production migration WebContents can load only storage-migration.html while active.
    const migrationContents = { id: 3 } as unknown as WebContents;
    const release = allowStorageMigrationNavigation(migrationContents, "/app/dist");
    expect(isAllowedSessionFrameRequest({
      url: "file:///app/dist/storage-migration.html",
      resourceType: "mainFrame",
      webContents: migrationContents,
      webContentsId: 3,
      frame: null,
    }, { isDev: false })).toBe(true);
    expect(isAllowedSessionFrameRequest({
      url: "tungstn-app://renderer/storage-migration.html",
      resourceType: "mainFrame",
      webContents: migrationContents,
      webContentsId: 3,
      frame: null,
    }, { isDev: false })).toBe(true);
    expect(isAllowedSessionFrameRequest({
      url: "https://example.org/",
      resourceType: "mainFrame",
      webContents: migrationContents,
      webContentsId: 3,
      frame: null,
    }, { isDev: false })).toBe(false);
    release();
    expect(isAllowedSessionFrameRequest({
      url: "file:///app/dist/storage-migration.html",
      resourceType: "mainFrame",
      webContents: migrationContents,
      webContentsId: 3,
      frame: null,
    }, { isDev: false })).toBe(false);

    const releaseStaged = allowStorageMigrationNavigation(migrationContents, "/tmp/session/.storage-migration-test.html");
    expect(isAllowedSessionFrameRequest({
      url: "file:///tmp/session/.storage-migration-test.html",
      resourceType: "mainFrame",
      webContents: migrationContents,
      webContentsId: 3,
      frame: null,
    }, { isDev: false })).toBe(true);
    releaseStaged();

    // Session lock registration is idempotent per session.
    const onBeforeRequest = vi.fn();
    const session = { webRequest: { onBeforeRequest } } as unknown as Session;
    registerSessionNavigationLock(session, { isDev: true });
    registerSessionNavigationLock(session, { isDev: true });
    expect(onBeforeRequest).toHaveBeenCalledOnce();
  });

  it("excludes general HTTPS/WSS network and media egress and restricts frame-src to YouTube, Vimeo, Spotify, and SoundCloud embeds in renderer CSP", () => {
    const directives = rendererCsp.split("; ");
    const images = directives.find(entry => entry.startsWith("img-src "))?.split(" ");
    expect(images).toContain("data:");
    expect(images).not.toContain("https:");

    const media = directives.find(entry => entry.startsWith("media-src "))?.split(" ");
    expect(media).toContain("mxc:");
    expect(media).toContain("tungstn-media-playback:");
    expect(media).not.toContain("https:");

    const connect = directives.find(entry => entry.startsWith("connect-src "))?.split(" ");
    expect(connect).toEqual(["connect-src", "'self'", "mxc:"]);
    expect(connect).not.toContain("https:");
    expect(connect).not.toContain("wss:");

    const frames = directives.find(entry => entry.startsWith("frame-src "))?.split(" ");
    expect(frames).toContain("https://www.youtube-nocookie.com/embed/");
    expect(frames).toContain("https://player.vimeo.com/video/");
    expect(frames).toContain("https://open.spotify.com/embed/");
    expect(frames).toContain("https://w.soundcloud.com/player/");
    expect(frames).not.toContain("https://www.youtube.com");
    expect(frames).not.toContain("https://www.youtube-nocookie.com");
    expect(frames).not.toContain("https://player.vimeo.com");
    expect(frames).not.toContain("https://open.spotify.com");
    expect(frames).not.toContain("https://w.soundcloud.com");
    expect(frames).not.toContain("https://www.tiktok.com");
  });

  it("denies external http/https/ws/wss subresource egress from trusted app frames and workers while preserving third-party embeds and dev HMR", () => {
    const prodMainFrame = { url: "tungstn-app://renderer/index.html" };
    const prodContents = { id: 21, mainFrame: prodMainFrame } as unknown as WebContents;
    const prodBundledSubframe = { parent: prodMainFrame, url: "tungstn-app://renderer/login-shader.html" };
    const prodEmbedSubframe = {
      parent: prodMainFrame,
      url: "https://player.vimeo.com/video/76979871?autoplay=1&dnt=1",
    };

    for (const remoteUrl of [
      "https://example.com/api",
      "http://example.com/api",
      "wss://example.com/socket",
      "ws://localhost:5173/",
      "http://localhost:5173/src/main.tsx",
    ]) {
      expect(
        isAllowedSessionFrameRequest({
          url: remoteUrl,
          resourceType: "xhr",
          webContents: prodContents,
          webContentsId: 21,
          frame: prodMainFrame as unknown as OnBeforeRequestListenerDetails["frame"],
        }, { isDev: false }),
        `prod trusted-main ${remoteUrl}`,
      ).toBe(false);
      expect(
        isAllowedSessionFrameRequest({
          url: remoteUrl,
          resourceType: "xhr",
          webContents: prodContents,
          webContentsId: 21,
          frame: prodBundledSubframe as unknown as OnBeforeRequestListenerDetails["frame"],
        }, { isDev: false }),
        `prod bundled-subframe ${remoteUrl}`,
      ).toBe(false);
      expect(
        isAllowedSessionFrameRequest({
          url: remoteUrl,
          resourceType: "xhr",
          webContents: prodContents,
          webContentsId: 21,
          frame: null,
          referrer: "tungstn-app://renderer/assets/worker.js",
        }, { isDev: false }),
        `prod trusted-worker ${remoteUrl}`,
      ).toBe(false);
      // Production Referrer-Policy: same-origin strips Referer on cross-origin worker requests;
      // missing referrer (initiator "unknown") and detached/destroyed frames must fail closed.
      expect(
        isAllowedSessionFrameRequest({
          url: remoteUrl,
          resourceType: remoteUrl.startsWith("ws") ? "webSocket" : "xhr",
          webContents: prodContents,
          webContentsId: 21,
          frame: null,
          referrer: "",
        }, { isDev: false }),
        `prod stripped-referrer worker ${remoteUrl}`,
      ).toBe(false);
      expect(
        isAllowedSessionFrameRequest({
          url: remoteUrl,
          resourceType: "ping",
          webContents: prodContents,
          webContentsId: 21,
          frame: { url: "tungstn-app://renderer/index.html", detached: true } as unknown as OnBeforeRequestListenerDetails["frame"],
          referrer: "",
        }, { isDev: false }),
        `prod detached frame ${remoteUrl}`,
      ).toBe(false);
    }

    // Trusted frames retain data: and blob: subresources in production.
    expect(
      isAllowedSessionFrameRequest({
        url: "data:audio/ogg;base64,T2dnUw==",
        resourceType: "media",
        webContents: prodContents,
        webContentsId: 21,
        frame: prodMainFrame as unknown as OnBeforeRequestListenerDetails["frame"],
      }, { isDev: false }),
    ).toBe(true);
    expect(
      isAllowedSessionFrameRequest({
        url: "blob:tungstn-app://renderer/550e8400-e29b-41d4-a716-446655440000",
        resourceType: "image",
        webContents: prodContents,
        webContentsId: 21,
        frame: prodMainFrame as unknown as OnBeforeRequestListenerDetails["frame"],
      }, { isDev: false }),
    ).toBe(true);

    // Approved third-party embeds keep loading non-telemetry https: assets while telemetry stays blocked.
    expect(
      isAllowedSessionFrameRequest({
        url: "https://f.vimeocdn.com/p/4.0.0/js/player.js",
        resourceType: "script",
        webContents: prodContents,
        webContentsId: 21,
        frame: prodEmbedSubframe as unknown as OnBeforeRequestListenerDetails["frame"],
      }, { isDev: false }),
    ).toBe(true);
    expect(
      isAllowedSessionFrameRequest({
        url: "https://fresnel.vimeocdn.com/add/player-stats",
        resourceType: "xhr",
        webContents: prodContents,
        webContentsId: 21,
        frame: prodEmbedSubframe as unknown as OnBeforeRequestListenerDetails["frame"],
      }, { isDev: false }),
    ).toBe(false);

    // Dev mode allows Vite origin and HMR WebSocket from trusted frames/workers, but still blocks arbitrary external hosts.
    const devMainFrame = { url: "http://localhost:5173/#/app" };
    const devContents = { id: 22, mainFrame: devMainFrame } as unknown as WebContents;
    expect(
      isAllowedSessionFrameRequest({
        url: "http://localhost:5173/src/main.tsx",
        resourceType: "script",
        webContents: devContents,
        webContentsId: 22,
        frame: devMainFrame as unknown as OnBeforeRequestListenerDetails["frame"],
      }, { isDev: true }),
    ).toBe(true);
    expect(
      isAllowedSessionFrameRequest({
        url: "ws://localhost:5173/",
        resourceType: "webSocket",
        webContents: devContents,
        webContentsId: 22,
        frame: devMainFrame as unknown as OnBeforeRequestListenerDetails["frame"],
      }, { isDev: true }),
    ).toBe(true);
    expect(
      isAllowedSessionFrameRequest({
        url: "https://example.com/exfil",
        resourceType: "xhr",
        webContents: devContents,
        webContentsId: 22,
        frame: devMainFrame as unknown as OnBeforeRequestListenerDetails["frame"],
      }, { isDev: true }),
    ).toBe(false);
    expect(
      isAllowedSessionFrameRequest({
        url: "wss://example.com/exfil",
        resourceType: "webSocket",
        webContents: devContents,
        webContentsId: 22,
        frame: devMainFrame as unknown as OnBeforeRequestListenerDetails["frame"],
      }, { isDev: true }),
    ).toBe(false);
  });

  it("isolates the Windows screen-share picker session and WebContents in production and dev modes", () => {
    let prodBeforeRequest: ((
      details: OnBeforeRequestListenerDetails,
      callback: (response: { cancel?: boolean }) => void,
    ) => void) | null = null;
    const prodOnBeforeRequest = vi.fn((listener: (
      details: OnBeforeRequestListenerDetails,
      callback: (response: { cancel?: boolean }) => void,
    ) => void) => {
      prodBeforeRequest = listener;
    });
    const prodPickerSession = { webRequest: { onBeforeRequest: prodOnBeforeRequest } } as unknown as Session;

    registerScreenSharePickerSessionLock(prodPickerSession, {
      isDev: false,
      allowedDocumentUrl: "tungstn-picker://picker/screen-share-picker.html",
      allowedAssetOrigin: "tungstn-picker://picker",
      allowedAssetPathPrefix: "/assets/",
    });
    // Subsequent global session lock must not overwrite the stricter picker session lock.
    registerSessionNavigationLock(prodPickerSession, { isDev: false });
    expect(prodOnBeforeRequest).toHaveBeenCalledOnce();

    const checkProd = (
      url: string,
      method = "GET",
      resourceType: OnBeforeRequestListenerDetails["resourceType"] = "mainFrame",
    ) => {
      const cb = vi.fn();
      prodBeforeRequest!(
        { url, method, resourceType } as unknown as OnBeforeRequestListenerDetails,
        cb,
      );
      return cb.mock.calls[0]?.[0];
    };

    expect(checkProd("tungstn-picker://picker/screen-share-picker.html", "GET", "mainFrame")).toEqual({ cancel: false });
    expect(checkProd("tungstn-picker://picker/screen-share-picker.html", "HEAD", "mainFrame")).toEqual({ cancel: false });
    expect(checkProd("tungstn-picker://picker/assets/screen-share-picker-abc123.js", "GET", "script")).toEqual({ cancel: false });
    expect(checkProd("tungstn-picker://picker/assets/screen-share-picker-abc123.css", "HEAD", "stylesheet")).toEqual({ cancel: false });
    expect(checkProd("tungstn-picker://picker/assets/fonts/inter.woff2", "GET", "font")).toEqual({ cancel: false });
    expect(checkProd("data:image/png;base64,iVBORw0KGgo=", "GET", "image")).toEqual({ cancel: false });
    expect(checkProd("data:image/jpeg;base64,/9j/4AAQ", "GET", "image")).toEqual({ cancel: false });
    expect(checkProd("data:image/webp;base64,UklGRg==", "GET", "image")).toEqual({ cancel: false });

    for (const blocked of [
      ["tungstn-picker://picker/screen-share-picker.html", "POST", "xhr"],
      ["tungstn-picker://picker/screen-share-picker.html", "GET", "xhr"],
      ["tungstn-picker://picker/screen-share-picker.html", "GET", "subFrame"],
      ["tungstn-picker://picker/screen-share-picker.html?x=1", "GET", "mainFrame"],
      ["tungstn-picker://picker/assets/../screen-share-picker.html", "GET", "mainFrame"],
      ["tungstn-picker://picker/assets/%2e%2e/screen-share-picker.html", "GET", "mainFrame"],
      ["tungstn-picker://picker/other.html", "GET", "mainFrame"],
      ["tungstn-picker://picker/assets/", "GET", "script"],
      ["tungstn-picker://picker/assets/app.js", "GET", "mainFrame"],
      ["tungstn-picker://picker/assets/app.js?v=1", "GET", "script"],
      ["tungstn-picker://picker/assets/../index.html", "GET", "script"],
      ["tungstn-picker://picker/assets/%2e%2e/index.html", "GET", "script"],
      ["tungstn-picker://picker/assets/a%2fb.js", "GET", "script"],
      ["tungstn-picker://user:pass@picker/assets/app.js", "GET", "script"],
      ["https://example.org/", "GET", "xhr"],
      ["http://localhost:5173/screen-share-picker.html", "GET", "mainFrame"],
      ["ws://localhost:5173/", "GET", "webSocket"],
      ["file:///C:/Windows/win.ini", "GET", "mainFrame"],
      ["tungstn-app://renderer/index.html", "GET", "mainFrame"],
      ["mxc://example.org/secret", "GET", "image"],
      ["tungstn-media-playback://media", "GET", "media"],
      ["devtools://devtools/bundled/inspector.html", "GET", "mainFrame"],
      ["data:text/html,<h1>xss</h1>", "GET", "mainFrame"],
      ["data:image/svg+xml;base64,PHN2Zz4=", "GET", "image"],
    ] as const) {
      expect(checkProd(blocked[0], blocked[1], blocked[2]), blocked[0]).toEqual({ cancel: true });
    }

    // Dev session lock permits Vite dev server origin + HMR + base64 images + attached DevTools,
    // while still blocking external origins, tungstn-app:, mxc:, tungstn-media-*, and file:.
    let devBeforeRequest: ((
      details: OnBeforeRequestListenerDetails,
      callback: (response: { cancel?: boolean }) => void,
    ) => void) | null = null;
    const devOnBeforeRequest = vi.fn((listener: (
      details: OnBeforeRequestListenerDetails,
      callback: (response: { cancel?: boolean }) => void,
    ) => void) => {
      devBeforeRequest = listener;
    });
    const devPickerSession = { webRequest: { onBeforeRequest: devOnBeforeRequest } } as unknown as Session;
    registerScreenSharePickerSessionLock(devPickerSession, {
      isDev: true,
      allowedDocumentUrl: "http://localhost:5173/screen-share-picker.html",
      allowedAssetOrigin: "http://localhost:5173",
      allowedAssetPathPrefix: "/assets/",
    });

    const checkDev = (
      url: string,
      method = "GET",
      resourceType: OnBeforeRequestListenerDetails["resourceType"] = "script",
      extra: Partial<OnBeforeRequestListenerDetails> = {},
    ) => {
      const cb = vi.fn();
      devBeforeRequest!(
        { url, method, resourceType, ...extra } as unknown as OnBeforeRequestListenerDetails,
        cb,
      );
      return cb.mock.calls[0]?.[0];
    };

    expect(checkDev("http://localhost:5173/screen-share-picker.html", "GET", "mainFrame")).toEqual({ cancel: false });
    expect(checkDev("http://localhost:5173/@vite/client", "GET", "script")).toEqual({ cancel: false });
    expect(checkDev("http://localhost:5173/src/features/voice/picker-window/main.tsx?t=1", "GET", "script")).toEqual({ cancel: false });
    expect(checkDev("ws://localhost:5173/", "GET", "webSocket")).toEqual({ cancel: false });
    expect(checkDev("data:image/png;base64,iVBORw0KGgo=", "GET", "image")).toEqual({ cancel: false });
    expect(
      checkDev("devtools://devtools/bundled/inspector.html", "GET", "mainFrame", {
        webContents: { mainFrame: { url: "about:blank" } } as unknown as WebContents,
      }),
    ).toEqual({ cancel: false });

    for (const blocked of [
      ["http://localhost:5173/other.html", "GET", "mainFrame"],
      ["http://localhost:5173/assets/../screen-share-picker.html", "GET", "mainFrame"],
      ["http://localhost:5173/login-shader.html", "GET", "subFrame"],
      ["https://example.org/api", "GET", "xhr"],
      ["wss://example.org/socket", "GET", "webSocket"],
      ["tungstn-app://renderer/index.html", "GET", "mainFrame"],
      ["mxc://example.org/secret", "GET", "image"],
      ["tungstn-media-playback://media", "GET", "media"],
      ["file:///C:/Windows/win.ini", "GET", "mainFrame"],
    ] as const) {
      expect(checkDev(blocked[0], blocked[1], blocked[2]), blocked[0]).toEqual({ cancel: true });
    }
    expect(
      checkDev("devtools://devtools/bundled/inspector.html", "GET", "mainFrame", {
        webContents: {
          mainFrame: { url: "http://localhost:5173/screen-share-picker.html" },
        } as unknown as WebContents,
      }),
    ).toEqual({ cancel: true });

    const mainWindow = {
      isDestroyed: () => false,
      webContents: { id: 1 },
    } as unknown as BrowserWindow;
    const pickerContents = Object.assign(new EventEmitter(), {
      id: 42,
      session: prodPickerSession,
      setWindowOpenHandler: vi.fn(),
      getURL: () => "tungstn-picker://picker/screen-share-picker.html",
      isDestroyed: () => false,
      stop: vi.fn(),
      close: vi.fn(),
    });
    const release = allowScreenSharePickerNavigation(
      pickerContents as unknown as WebContents,
      "tungstn-picker://picker/screen-share-picker.html",
    );
    registerGlobalWebContentsNavigationLock(
      pickerContents as unknown as WebContents,
      { isDev: false },
      () => mainWindow,
    );

    const allowPrevent = vi.fn();
    pickerContents.emit("will-navigate", {
      url: "tungstn-picker://picker/screen-share-picker.html",
      preventDefault: allowPrevent,
    });
    expect(allowPrevent).not.toHaveBeenCalled();

    const subframePrevent = vi.fn();
    pickerContents.emit("will-frame-navigate", {
      url: "tungstn-picker://picker/screen-share-picker.html",
      isMainFrame: false,
      preventDefault: subframePrevent,
    });
    expect(subframePrevent).toHaveBeenCalledOnce();

    const blockPrevent = vi.fn();
    pickerContents.emit("will-navigate", {
      url: "tungstn-app://renderer/index.html",
      preventDefault: blockPrevent,
    });
    expect(blockPrevent).toHaveBeenCalledOnce();

    release();
    const afterReleasePrevent = vi.fn();
    pickerContents.emit("will-navigate", {
      url: "tungstn-picker://picker/screen-share-picker.html",
      preventDefault: afterReleasePrevent,
    });
    expect(afterReleasePrevent).toHaveBeenCalledOnce();
  });
});
