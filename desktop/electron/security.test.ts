import { describe, expect, it, vi } from "vitest";
import type { BrowserWindow, IpcMainInvokeEvent, WebFrameMain } from "electron";
import {
  APP_DOCUMENT_URL,
  APP_ORIGIN,
  DEV_APP_ORIGIN,
  clearAuthorizedProtocolRequests,
  createAppSenderValidator,
  disableSessionBackgroundNetworking,
  isAllowedCustomAudioFile,
  isAllowedExternalUrl,
  isTrustedAppDocument,
  isTrustedAppFrame,
  isTrustedAppPermissionRequest,
  isTrustedProtocolRequest,
  recordAuthorizedProtocolRequest,
} from "./security";

const documentUrl = APP_DOCUMENT_URL;
const policy = { isDev: false };

function windowFixture(url = documentUrl) {
  const frame = { url, detached: false, isDestroyed: () => false } as WebFrameMain;
  const sender = { mainFrame: frame, isDestroyed: () => false, getURL: () => url };
  const win = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  const event = { sender, senderFrame: frame } as IpcMainInvokeEvent;
  return { frame, sender, win, event };
}

describe("security URL guards", () => {
  it("allows only explicitly approved external protocols", () => {
    expect(isAllowedExternalUrl("https://example.com")).toBe(true);
    expect(isAllowedExternalUrl("mailto:security@example.com")).toBe(true);
    expect(isAllowedExternalUrl("matrix:u/alice:example.org")).toBe(true);

    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedExternalUrl("data:text/html;base64,abcd")).toBe(false);
    expect(isAllowedExternalUrl("not a url")).toBe(false);
  });

  it("accepts only the packaged entry point, including hash routes", () => {
    expect(isTrustedAppDocument(documentUrl, policy)).toBe(true);
    expect(isTrustedAppDocument(`${documentUrl}#/chat/room`, policy)).toBe(true);
    expect(isTrustedAppDocument(documentUrl.replace("index.html", "%69ndex%2ehtml"), policy)).toBe(false);
    expect(isTrustedAppDocument(new URL("./child/../index.html", documentUrl).href, policy)).toBe(true);
  });

  it.each([
    "file:///tmp/unrelated.html",
    new URL("other.html", documentUrl).href,
    new URL("../dist-other/index.html", documentUrl).href,
    `${documentUrl}.html`,
    `${documentUrl}/child`,
    `${documentUrl}?other.html`,
    "file://remote-host/tmp/index.html",
    "file:///invalid%zz/index.html",
    "file:///tmp%2findex.html",
    "https://example.com/index.html",
    "http://localhost:5173/",
    "not a url",
    "file://",
  ])("rejects unrelated or malformed packaged documents: %s", (url) => {
    expect(isTrustedAppDocument(url, policy)).toBe(false);
  });

  it("constrains development navigation to the configured local application document", () => {
    const dev = { ...policy, isDev: true };
    expect(isTrustedAppDocument("http://localhost:5173/#/home", dev)).toBe(true);
    for (const url of ["https://localhost:5173", "http://localhost:5174", "http://127.0.0.1:5173", "https://evil.example", "http://localhost:5173/other.html", "http://user@localhost:5173/", documentUrl]) {
      expect(isTrustedAppDocument(url, dev)).toBe(false);
    }
  });

  it("only allows supported custom audio file types", () => {
    expect(isAllowedCustomAudioFile("/tmp/notify.ogg")).toBe(true);
    expect(isAllowedCustomAudioFile("C:\\Users\\me\\notify.mp3")).toBe(true);
    expect(isAllowedCustomAudioFile("/tmp/notify.wav")).toBe(true);
    expect(isAllowedCustomAudioFile("/tmp/notify.flac")).toBe(true);
    expect(isAllowedCustomAudioFile("/tmp/notify.m4a")).toBe(true);

    expect(isAllowedCustomAudioFile("/tmp/notify.js")).toBe(false);
    expect(isAllowedCustomAudioFile("/tmp/notify.html")).toBe(false);
    expect(isAllowedCustomAudioFile("/tmp/notify")).toBe(false);
  });
});

describe("production application sender validator", () => {
  it("accepts only the live application's main frame and follows window replacement", () => {
    const original = windowFixture(`${documentUrl}#/home`);
    let current: BrowserWindow | null = original.win;
    const trusted = createAppSenderValidator(() => current, policy);
    expect(trusted(original.event)).toBe(true);
    const replacement = windowFixture();
    expect(trusted(replacement.event)).toBe(false);
    current = replacement.win;
    expect(trusted(original.event)).toBe(false);
    expect(trusted(replacement.event)).toBe(true);
    current = null;
    expect(trusted(replacement.event)).toBe(false);
  });

  it("rejects same-URL subframes and unrelated windows or sender objects", () => {
    const app = windowFixture();
    const other = windowFixture();
    const trusted = createAppSenderValidator(() => app.win, policy);
    expect(trusted(other.event)).toBe(false);
    expect(trusted({ ...app.event, sender: other.win.webContents })).toBe(false);
    expect(trusted({ ...app.event, senderFrame: other.frame })).toBe(false);
    expect(trusted({ ...app.event, senderFrame: null })).toBe(false);
  });

  it.each(["frame", "contents", "window", "detached", "throwing", "untrusted"])("rejects a destroyed, missing or invalid %s", (failure) => {
    const app = windowFixture();
    if (failure === "frame") app.frame.isDestroyed = () => true;
    if (failure === "contents") app.sender.isDestroyed = () => true;
    if (failure === "window") app.win.isDestroyed = () => true;
    if (failure === "detached") Object.defineProperty(app.frame, "detached", { value: true });
    if (failure === "throwing") Object.defineProperty(app.event, "senderFrame", { get: () => { throw new Error("Frame disposed"); } });
    if (failure === "untrusted") Object.defineProperty(app.frame, "url", { value: "file:///tmp/other.html" });
    const trusted = createAppSenderValidator(() => app.win, policy);
    expect(trusted(app.event)).toBe(false);
  });

  it("validates full documents and live frames for media permissions", () => {
    const app = windowFixture();
    const details = { isMainFrame: true, requestingUrl: documentUrl };
    const allowed = (request = details, win = app.win) => isTrustedAppPermissionRequest(app.win.webContents, request, win, policy);
    expect(allowed()).toBe(true);
    expect(allowed({ ...details, isMainFrame: false })).toBe(false);
    expect(allowed({ ...details, requestingUrl: "file://" })).toBe(false);
    expect(allowed({ ...details, requestingUrl: "file:///tmp/other.html" })).toBe(false);
    expect(allowed(details, windowFixture().win)).toBe(false);
    expect(isTrustedAppPermissionRequest(app.win.webContents, { isMainFrame: true }, app.win, policy)).toBe(false);
    expect(isTrustedAppFrame(null, app.win, policy)).toBe(false);
    expect(isTrustedAppFrame(app.frame, app.win, policy)).toBe(true);
    app.frame.isDestroyed = () => true;
    expect(allowed()).toBe(false);
    expect(isTrustedAppFrame(app.frame, app.win, policy)).toBe(false);
  });

  it("enforces fail-closed provenance on same-origin and cross-scheme custom protocol requests", () => {
    clearAuthorizedProtocolRequests();
    const req = (headers?: Record<string, string>) =>
      new Request("tungstn-app://renderer/index.html", headers ? { headers } : undefined);
    const mediaReq = (headers?: Record<string, string>) =>
      new Request("tungstn-media-cache://thumb", headers ? { headers } : undefined);

    // Same-origin mode (default, used by tungstn-app://):
    // Fails closed when Origin, Referer, and Sec-Fetch-Site are all absent without a verified navigation or session grant.
    expect(isTrustedProtocolRequest(req(), { isDev: false })).toBe(false);
    expect(isTrustedProtocolRequest(req({ "Sec-Fetch-Site": "none" }), { isDev: false })).toBe(false);
    expect(
      isTrustedProtocolRequest(
        req({ "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }),
        { isDev: false },
      ),
    ).toBe(true);
    expect(
      isTrustedProtocolRequest(
        req({ "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" }),
        { isDev: false },
      ),
    ).toBe(false);
    expect(
      isTrustedProtocolRequest(
        req({ "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }),
        { isDev: false },
      ),
    ).toBe(false);
    // Electron protocol.handle main-frame navigation Request with Fetch mode/destination metadata.
    const navDocReq = {
      url: "tungstn-app://renderer/index.html",
      method: "GET",
      mode: "navigate",
      destination: "document",
      headers: new Headers(),
      referrer: "",
    } as unknown as Request;
    expect(isTrustedProtocolRequest(navDocReq, { isDev: false }, { sameOriginOnly: true })).toBe(true);
    expect(isTrustedProtocolRequest(navDocReq, { isDev: false }, { sameOriginOnly: false })).toBe(false);

    expect(isTrustedProtocolRequest(req({ "Sec-Fetch-Site": "same-origin" }), { isDev: false })).toBe(true);
    expect(isTrustedProtocolRequest(req({ "Sec-Fetch-Site": "same-origin", Origin: APP_ORIGIN }), { isDev: false })).toBe(true);
    expect(isTrustedProtocolRequest(req({ "Sec-Fetch-Site": "same-origin", Referer: `${APP_ORIGIN}/index.html` }), { isDev: false })).toBe(true);
    expect(isTrustedProtocolRequest(req({ Origin: DEV_APP_ORIGIN }), { isDev: true })).toBe(true);
    expect(isTrustedProtocolRequest(req({ Referer: `${DEV_APP_ORIGIN}/` }), { isDev: true })).toBe(true);

    const sameOriginRejectedHeaders: Record<string, string>[] = [
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Site": "" },
      { "Sec-Fetch-Site": "none" },
      { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "script" },
      { Origin: "null" },
      { Origin: "https://www.youtube-nocookie.com" },
      { Origin: "https://player.vimeo.com" },
      { Origin: DEV_APP_ORIGIN },
      { Referer: "https://player.vimeo.com/video/76979871" },
      { Referer: "blob:https://player.vimeo.com/550e8400-e29b-41d4-a716-446655440000" },
      { Referer: "blob:null/550e8400-e29b-41d4-a716-446655440000" },
      { Origin: APP_ORIGIN, Referer: "https://player.vimeo.com/video/76979871" },
      { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN },
    ];
    for (const headers of sameOriginRejectedHeaders) {
      expect(isTrustedProtocolRequest(req(headers), { isDev: false }, { sameOriginOnly: true }), JSON.stringify(headers)).toBe(false);
    }

    expect(isTrustedProtocolRequest(req({ "Sec-Fetch-Site": "cross-site", Origin: DEV_APP_ORIGIN }), { isDev: true }, { sameOriginOnly: true })).toBe(false);
    expect(isTrustedProtocolRequest(req({ Origin: "null" }), { isDev: true })).toBe(false);

    // Cross-scheme mode (used by mxc://, tungstn-media-playback://, tungstn-media-cache://, tungstn-media-download://)
    // Fails closed when Origin, Referer, and Sec-Fetch-Site are all absent without a session grant.
    expect(isTrustedProtocolRequest(mediaReq(), { isDev: false }, { sameOriginOnly: false })).toBe(false);
    expect(isTrustedProtocolRequest(mediaReq({ "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN }), { isDev: false }, { sameOriginOnly: false })).toBe(true);
    expect(isTrustedProtocolRequest(mediaReq({ "Sec-Fetch-Site": "cross-site", Referer: `${APP_ORIGIN}/index.html` }), { isDev: false }, { sameOriginOnly: false })).toBe(true);
    expect(isTrustedProtocolRequest(mediaReq({ "Sec-Fetch-Site": "cross-site", Origin: DEV_APP_ORIGIN }), { isDev: true }, { sameOriginOnly: false })).toBe(true);
    expect(isTrustedProtocolRequest(mediaReq({ "Sec-Fetch-Site": "cross-site", Referer: `${DEV_APP_ORIGIN}/` }), { isDev: true }, { sameOriginOnly: false })).toBe(true);

    const crossSchemeRejectedHeaders: Record<string, string>[] = [
      { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      { "Sec-Fetch-Site": "cross-site", Origin: "https://player.vimeo.com" },
      { "Sec-Fetch-Site": "cross-site", Origin: "null" },
      { "Sec-Fetch-Site": "cross-site", Origin: DEV_APP_ORIGIN },
      { "Sec-Fetch-Site": "cross-site", Referer: "blob:https://player.vimeo.com/550e8400-e29b-41d4-a716-446655440000" },
      { Referer: "https://www.youtube-nocookie.com/embed/marQriyYulo" },
      { Referer: "blob:https://www.youtube-nocookie.com/550e8400-e29b-41d4-a716-446655440000" },
    ];
    for (const headers of crossSchemeRejectedHeaders) {
      expect(isTrustedProtocolRequest(mediaReq(headers), { isDev: false }, { sameOriginOnly: false }), JSON.stringify(headers)).toBe(false);
    }

    // Request.referrer property fallback when Referer header is absent: both third-party and "about:client" fail closed without a grant.
    const mockThirdPartyReferrerReq = {
      url: "tungstn-media-cache://thumb",
      method: "GET",
      headers: new Headers(),
      referrer: "https://player.vimeo.com/video/76979871",
    } as unknown as Request;
    expect(isTrustedProtocolRequest(mockThirdPartyReferrerReq, { isDev: false }, { sameOriginOnly: false })).toBe(false);

    const mockAboutClientReq = {
      url: "tungstn-media-cache://thumb",
      method: "GET",
      headers: new Headers(),
      referrer: "about:client",
    } as unknown as Request;
    expect(isTrustedProtocolRequest(mockAboutClientReq, { isDev: false }, { sameOriginOnly: false })).toBe(false);

    // Single-use grant minted by filterless onBeforeRequest authorizes headerless (no-referrer + corsEnabled: false)
    // and cross-site-without-Origin media loads, is consumed on use, and never overrides explicit untrusted Origin/Referer.
    recordAuthorizedProtocolRequest("GET", "tungstn-media-cache://thumb");
    expect(
      isTrustedProtocolRequest(mediaReq({ Origin: "https://player.vimeo.com" }), { isDev: false }, { sameOriginOnly: false }),
    ).toBe(false);
    // Grant was NOT stolen by the rejected untrusted Origin request.
    expect(isTrustedProtocolRequest(mediaReq(), { isDev: false }, { sameOriginOnly: false })).toBe(true);
    // Replay fails closed after single-use consumption.
    expect(isTrustedProtocolRequest(mediaReq(), { isDev: false }, { sameOriginOnly: false })).toBe(false);

    recordAuthorizedProtocolRequest("GET", "tungstn-media-cache://thumb");
    expect(isTrustedProtocolRequest(mediaReq({ "Sec-Fetch-Site": "cross-site" }), { isDev: false }, { sameOriginOnly: false })).toBe(true);
    expect(isTrustedProtocolRequest(mediaReq({ "Sec-Fetch-Site": "cross-site" }), { isDev: false }, { sameOriginOnly: false })).toBe(false);
    clearAuthorizedProtocolRequests();
  });
});

describe("disableSessionBackgroundNetworking", () => {
  it("disables spellcheck and clears spellcheck languages on Linux and Windows", () => {
    for (const platform of ["linux", "win32"] as const) {
      const targetSession = {
        setSpellCheckerEnabled: vi.fn(),
        setSpellCheckerLanguages: vi.fn(),
      };

      disableSessionBackgroundNetworking(targetSession, platform);

      expect(targetSession.setSpellCheckerEnabled).toHaveBeenCalledExactlyOnceWith(false);
      expect(targetSession.setSpellCheckerLanguages).toHaveBeenCalledExactlyOnceWith([]);
    }
  });

  it("disables spellcheck without calling setSpellCheckerLanguages on macOS", () => {
    const targetSession = {
      setSpellCheckerEnabled: vi.fn(),
      setSpellCheckerLanguages: vi.fn(),
    };

    disableSessionBackgroundNetworking(targetSession, "darwin");

    expect(targetSession.setSpellCheckerEnabled).toHaveBeenCalledExactlyOnceWith(false);
    expect(targetSession.setSpellCheckerLanguages).not.toHaveBeenCalled();
  });

  it("tolerates missing session instances or partial mocks", () => {
    expect(() => disableSessionBackgroundNetworking(null, "linux")).not.toThrow();
    expect(() => disableSessionBackgroundNetworking(undefined, "win32")).not.toThrow();
    expect(() => disableSessionBackgroundNetworking({}, "linux")).not.toThrow();
  });
});
