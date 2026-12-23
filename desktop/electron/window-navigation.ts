import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  shell,
  type BrowserWindow,
  type OnBeforeRequestListenerDetails,
  type Session,
  type WebContents,
  type WebFrameMain,
} from "electron";
import {
  APP_DOCUMENT_URL,
  APP_ORIGIN,
  APP_SCHEME,
  DEV_APP_ORIGIN,
  DEV_APP_URL,
  extractNormalizedUrlOrigin,
  isAllowedExternalUrl,
  isTrustedAppDocument,
  recordAuthorizedProtocolRequest,
  type AppDocumentPolicy,
} from "./security";
import { isAllowedEmbedUrl } from "./embed-policy";

const STORAGE_MIGRATION_FILE = "storage-migration.html";
const DEV_APP_HOST = new URL(DEV_APP_ORIGIN).host;
const PRIVILEGED_INTERNAL_SCHEMES = new Set([
  `${APP_SCHEME}:`,
  "mxc:",
  "tungstn-media-playback:",
  "tungstn-media-cache:",
  "tungstn-media-download:",
]);
const BLOCKED_EMBED_TELEMETRY_HOSTS = new Set([
  "fresnel.vimeocdn.com",
  "googleads.g.doubleclick.net",
  "static.doubleclick.net",
  "pagead2.googlesyndication.com",
  "eventlogger.soundcloud.com",
  "promoted.soundcloud.com",
  "sb.scorecardresearch.com",
  "www.googletagmanager.com",
  "www.google-analytics.com",
  "pixel.spotify.com",
  "adeventtracker.spotify.com",
  "gabo-receiver-service.spotify.com",
  "log2.spotify.com",
  "event-reporting.spotify.com",
]);
const lockedSessions = new WeakSet<Session>();
const guardedWebContents = new WeakSet<WebContents>();
const migrationAllowedUrlsByContents = new WeakMap<WebContents, ReadonlySet<string>>();
const migrationAllowedUrlsById = new Map<number, ReadonlySet<string>>();
const pickerAllowedUrlByContents = new WeakMap<WebContents, string>();
const pickerAllowedUrlById = new Map<number, string>();
const ALLOWED_PICKER_DATA_IMAGE_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;

function defaultAppDocumentUrl(policy: AppDocumentPolicy): string {
  return policy.isDev ? DEV_APP_URL : APP_DOCUMENT_URL;
}

function isDevToolsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === "devtools:";
  } catch {
    return false;
  }
}

function normalizeUrlWithoutHash(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return null;
  }
}

function isAllowedMigrationNavigation(
  contents: WebContents | undefined | null,
  rawUrl: string,
  webContentsId?: number,
): boolean {
  const allowed = (contents ? migrationAllowedUrlsByContents.get(contents) : undefined)
    ?? (typeof webContentsId === "number" ? migrationAllowedUrlsById.get(webContentsId) : undefined);
  if (!allowed) return false;
  const normalized = normalizeUrlWithoutHash(rawUrl);
  return normalized !== null && allowed.has(normalized);
}

export function allowStorageMigrationNavigation(contents: WebContents, migrationTarget: string): () => void {
  const fileTarget = migrationTarget.toLowerCase().endsWith(".html")
    ? path.resolve(migrationTarget)
    : path.join(path.resolve(migrationTarget), STORAGE_MIGRATION_FILE);
  const allowed = new Set<string>([
    pathToFileURL(fileTarget).href,
    new URL(STORAGE_MIGRATION_FILE, APP_DOCUMENT_URL).href,
  ]);
  migrationAllowedUrlsByContents.set(contents, allowed);
  const id = typeof contents.id === "number" ? contents.id : null;
  if (id !== null) migrationAllowedUrlsById.set(id, allowed);

  return () => {
    migrationAllowedUrlsByContents.delete(contents);
    if (id !== null) migrationAllowedUrlsById.delete(id);
  };
}

function isAllowedScreenSharePickerNavigation(
  contents: WebContents | undefined | null,
  rawUrl: string,
  webContentsId?: number,
): boolean {
  const allowed = (contents ? pickerAllowedUrlByContents.get(contents) : undefined)
    ?? (typeof webContentsId === "number" ? pickerAllowedUrlById.get(webContentsId) : undefined);
  if (!allowed) return false;
  const normalized = normalizeUrlWithoutHash(rawUrl);
  return normalized !== null && normalized === allowed;
}

export function allowScreenSharePickerNavigation(
  contents: WebContents,
  allowedDocumentUrl: string,
): () => void {
  const normalized = normalizeUrlWithoutHash(allowedDocumentUrl);
  if (!normalized) {
    throw new Error("Invalid screen-share picker document URL");
  }
  pickerAllowedUrlByContents.set(contents, normalized);
  const id = typeof contents.id === "number" ? contents.id : null;
  if (id !== null) pickerAllowedUrlById.set(id, normalized);

  return () => {
    pickerAllowedUrlByContents.delete(contents);
    if (id !== null) pickerAllowedUrlById.delete(id);
  };
}

export interface ScreenSharePickerSessionLockOptions {
  isDev: boolean;
  allowedDocumentUrl: string;
  allowedAssetOrigin: string;
  allowedAssetPathPrefix: string;
}

function parseOriginProtocolAndHost(rawUrl: string): { protocol: string; host: string } | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password || !parsed.host) return null;
    return { protocol: parsed.protocol, host: parsed.host };
  } catch {
    return null;
  }
}

function hasSafeRawUrlPath(rawUrl: string): boolean {
  if (rawUrl.includes("\\") || rawUrl.includes("\0")) {
    return false;
  }
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) return false;
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) return false;
  const rawPathPart = rawUrl.slice(pathStart).split(/[?#]/, 1)[0] ?? "";
  if (!rawPathPart.startsWith("/")) return false;
  for (const rawSegment of rawPathPart.split("/")) {
    if (rawSegment === "." || rawSegment === "..") return false;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return false;
    }
    if (
      decoded === "."
      || decoded === ".."
      || decoded.includes("/")
      || decoded.includes("\\")
      || decoded.includes("\0")
    ) {
      return false;
    }
  }
  return true;
}

function hasSafeAssetPathname(rawUrl: string, pathname: string, allowedPrefix: string): boolean {
  if (!pathname.startsWith(allowedPrefix) || pathname.length <= allowedPrefix.length) {
    return false;
  }
  if (pathname.includes("\\") || pathname.includes("..")) {
    return false;
  }
  if (!hasSafeRawUrlPath(rawUrl)) {
    return false;
  }
  const schemeEnd = rawUrl.indexOf("://");
  const pathStart = rawUrl.indexOf("/", schemeEnd + 3);
  const rawPathPart = rawUrl.slice(pathStart).split(/[?#]/, 1)[0] ?? "";
  return rawPathPart.startsWith(allowedPrefix);
}

function isAllowedPickerDevToolsRequest(
  details: Pick<OnBeforeRequestListenerDetails, "url" | "resourceType" | "webContents" | "frame"> & {
    referrer?: string;
  },
  normalizedDocumentUrl: string,
): boolean {
  try {
    const frame = details.frame;
    const main = details.webContents?.mainFrame ?? null;
    const mainUrl = main && typeof main.url === "string" ? main.url : "";
    if (normalizeUrlWithoutHash(mainUrl) === normalizedDocumentUrl) {
      return false;
    }
    if (details.resourceType === "subFrame" || (frame && main && frame !== main)) {
      return isDevToolsUrl(mainUrl);
    }
    if (details.resourceType === "mainFrame") {
      return !mainUrl || mainUrl === "about:blank" || isDevToolsUrl(mainUrl);
    }
    if (frame && typeof frame.url === "string" && isDevToolsUrl(frame.url)) {
      return true;
    }
    if (isDevToolsUrl(mainUrl)) {
      return true;
    }
    if (typeof details.referrer === "string" && isDevToolsUrl(details.referrer.trim())) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function registerScreenSharePickerSessionLock(
  targetSession: Session,
  options: ScreenSharePickerSessionLockOptions,
): void {
  if (!targetSession?.webRequest?.onBeforeRequest || lockedSessions.has(targetSession)) return;
  const normalizedDocUrl = normalizeUrlWithoutHash(options.allowedDocumentUrl);
  const assetOrigin = parseOriginProtocolAndHost(options.allowedAssetOrigin);
  if (!normalizedDocUrl || !assetOrigin || !options.allowedAssetPathPrefix.startsWith("/")) {
    throw new Error("Invalid screen-share picker session lock options");
  }
  lockedSessions.add(targetSession);

  targetSession.webRequest.onBeforeRequest((details, callback) => {
    try {
      if (
        details.resourceType === "image"
        && ALLOWED_PICKER_DATA_IMAGE_URL_RE.test(details.url)
      ) {
        callback({ cancel: false });
        return;
      }

      const parsed = new URL(details.url);
      if (parsed.username || parsed.password) {
        callback({ cancel: true });
        return;
      }

      const method = typeof details.method === "string" ? details.method.toUpperCase() : "";
      const isReadMethod = method === "GET" || method === "HEAD";

      if (options.isDev) {
        if (isDevToolsUrl(details.url)) {
          callback({ cancel: !isAllowedPickerDevToolsRequest(details, normalizedDocUrl) });
          return;
        }
        if (parsed.protocol === "ws:" && parsed.host === DEV_APP_HOST) {
          callback({ cancel: false });
          return;
        }
        if (isReadMethod && parsed.origin === DEV_APP_ORIGIN) {
          if (details.resourceType === "subFrame") {
            callback({ cancel: true });
            return;
          }
          if (details.resourceType === "mainFrame") {
            const normalizedUrl = normalizeUrlWithoutHash(details.url);
            callback({
              cancel: !(
                normalizedUrl === normalizedDocUrl
                && !parsed.search
                && hasSafeRawUrlPath(details.url)
              ),
            });
            return;
          }
          callback({ cancel: false });
          return;
        }
        callback({ cancel: true });
        return;
      }

      if (!isReadMethod || details.resourceType === "subFrame") {
        callback({ cancel: true });
        return;
      }

      const normalizedUrl = normalizeUrlWithoutHash(details.url);
      if (
        details.resourceType === "mainFrame"
        && normalizedUrl === normalizedDocUrl
        && !parsed.search
        && hasSafeRawUrlPath(details.url)
      ) {
        callback({ cancel: false });
        return;
      }

      if (
        details.resourceType !== "mainFrame"
        && !parsed.search
        && parsed.protocol === assetOrigin.protocol
        && parsed.host === assetOrigin.host
        && hasSafeAssetPathname(details.url, parsed.pathname, options.allowedAssetPathPrefix)
      ) {
        callback({ cancel: false });
        return;
      }

      callback({ cancel: true });
    } catch {
      callback({ cancel: true });
    }
  });
}

function isDirectChildFrame(
  frame: WebFrameMain | null | undefined,
  main: WebFrameMain | null | undefined,
): boolean {
  try {
    if (!frame || !main || frame === main) return false;
    if (typeof frame.isDestroyed === "function" && frame.isDestroyed()) return false;
    if (frame.detached === true) return false;
    return frame.parent === main;
  } catch {
    return false;
  }
}

function isBundledLocalSubframeUrl(raw: string, appDocument: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return false;
    url.hash = "";
    return ["login-shader.html", "usercontent/index.html"].some(
      (file) => url.href === new URL(file, appDocument).href,
    );
  } catch {
    return false;
  }
}

function isInitialOrBundledSubframe(
  frame: WebFrameMain | null | undefined,
  appDocument: string,
): boolean {
  try {
    const currentUrl = typeof frame?.url === "string" ? frame.url.trim() : "";
    return currentUrl === ""
      || currentUrl === "about:blank"
      || isBundledLocalSubframeUrl(currentUrl, appDocument);
  } catch {
    return false;
  }
}

interface AllowedSubframeOptions {
  initiator?: WebFrameMain | null;
  allowBundledLocal: boolean;
}

function allowedSubframe(
  raw: string,
  appDocument: string,
  frame: WebFrameMain | null | undefined,
  main: WebFrameMain | null | undefined,
  options: AllowedSubframeOptions,
): boolean {
  if (!isDirectChildFrame(frame, main)) return false;
  if (isAllowedEmbedUrl(raw)) return true;
  if (!options.allowBundledLocal || !isBundledLocalSubframeUrl(raw, appDocument)) return false;
  // Prevent third-party embed iframes from navigating themselves (or sibling frames)
  // into bundled tungstn-app:// documents and minting protocol grants.
  if (options.initiator !== undefined && options.initiator !== main) {
    return false;
  }
  return isInitialOrBundledSubframe(frame, appDocument);
}

function isAllowedFrameNavigation(
  contents: WebContents,
  url: string,
  isMainFrame: boolean,
  frame: WebFrameMain | null,
  policy: AppDocumentPolicy,
  options: AllowedSubframeOptions,
): boolean {
  try {
    if (isMainFrame) return isTrustedAppDocument(url, policy);
    const main = contents.mainFrame;
    if (!main) return false;
    return isTrustedAppDocument(main.url, policy) && allowedSubframe(url, main.url, frame, main, options);
  } catch {
    return false;
  }
}

type SubresourceInitiatorKind =
  | "trusted-main"
  | "bundled-subframe"
  | "trusted-worker"
  | "devtools"
  | "migration"
  | "third-party"
  | "unknown";

function classifySubresourceInitiator(
  details: Pick<OnBeforeRequestListenerDetails, "webContents" | "webContentsId" | "frame" | "referrer">,
  policy: AppDocumentPolicy,
): SubresourceInitiatorKind {
  try {
    const frame = details.frame;
    if (frame) {
      if (typeof frame.isDestroyed === "function" && frame.isDestroyed()) return "unknown";
      if (frame.detached === true) return "unknown";
      const main = details.webContents?.mainFrame ?? null;
      const mainUrl = main && typeof main.url === "string" ? main.url : "";
      if (
        policy.isDev
        && typeof frame.url === "string"
        && isDevToolsUrl(frame.url)
        && (!mainUrl || !isTrustedAppDocument(mainUrl, policy))
      ) {
        return "devtools";
      }
      if (
        typeof frame.url === "string"
        && isAllowedMigrationNavigation(details.webContents, frame.url, details.webContentsId)
      ) {
        return "migration";
      }
      if (main && frame === main) {
        return isTrustedAppDocument(main.url, policy) ? "trusted-main" : "third-party";
      }
      if (
        isDirectChildFrame(frame, main)
        && main
        && isTrustedAppDocument(main.url, policy)
        && typeof frame.url === "string"
        && isBundledLocalSubframeUrl(frame.url, main.url)
      ) {
        return "bundled-subframe";
      }
      return "third-party";
    }

    if (typeof details.referrer === "string" && details.referrer.trim().length > 0) {
      const trimmedRef = details.referrer.trim();
      const unwrappedRef = trimmedRef.toLowerCase().startsWith("blob:")
        ? trimmedRef.slice(5)
        : trimmedRef;
      if (policy.isDev && isDevToolsUrl(unwrappedRef)) return "devtools";
      if (isAllowedMigrationNavigation(details.webContents, unwrappedRef, details.webContentsId)) {
        return "migration";
      }
      const refOrigin = extractNormalizedUrlOrigin(trimmedRef);
      if (refOrigin === APP_ORIGIN || (policy.isDev && refOrigin === DEV_APP_ORIGIN)) {
        return "trusted-worker";
      }
      return "third-party";
    }

    return "unknown";
  } catch {
    return "unknown";
  }
}

function isAllowedDevToolsRequest(
  details: Pick<OnBeforeRequestListenerDetails, "url" | "resourceType" | "webContents" | "frame"> & {
    referrer?: string;
  },
  policy: AppDocumentPolicy,
): boolean {
  if (!policy.isDev) return false;
  try {
    const frame = details.frame;
    const main = details.webContents?.mainFrame ?? null;
    const mainUrl = main && typeof main.url === "string" ? main.url : "";

    if (details.resourceType === "subFrame") {
      return isDevToolsUrl(mainUrl);
    }
    if (frame && main && frame !== main) {
      return isDevToolsUrl(mainUrl);
    }
    if (details.resourceType === "mainFrame") {
      // Allow DevTools' own WebContents to load devtools://, never the app's main document.
      return !mainUrl || !isTrustedAppDocument(mainUrl, policy);
    }
    if (frame && typeof frame.url === "string" && isDevToolsUrl(frame.url)) {
      return true;
    }
    if (isDevToolsUrl(mainUrl)) {
      return true;
    }
    if (typeof details.referrer === "string" && isDevToolsUrl(details.referrer.trim())) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isPrivilegedInternalUrl(rawUrl: string): boolean {
  try {
    return PRIVILEGED_INTERNAL_SCHEMES.has(new URL(rawUrl).protocol);
  } catch {
    return false;
  }
}

function isAllowedSessionSubresourceRequest(
  details: Pick<OnBeforeRequestListenerDetails, "url" | "webContents" | "webContentsId" | "frame" | "referrer">,
  policy: AppDocumentPolicy,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(details.url);
  } catch {
    return false;
  }

  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (BLOCKED_EMBED_TELEMETRY_HOSTS.has(normalizedHost)) {
    return false;
  }

  const initiator = classifySubresourceInitiator(details, policy);
  if (PRIVILEGED_INTERNAL_SCHEMES.has(parsed.protocol)) {
    if (parsed.protocol === `${APP_SCHEME}:`) {
      return initiator === "trusted-main"
        || initiator === "bundled-subframe"
        || initiator === "trusted-worker"
        || initiator === "devtools"
        || initiator === "migration";
    }

    return initiator === "trusted-main" || initiator === "devtools";
  }

  if (
    parsed.protocol === "http:"
    || parsed.protocol === "https:"
    || parsed.protocol === "ws:"
    || parsed.protocol === "wss:"
  ) {
    if (initiator === "third-party" || initiator === "devtools") {
      return true;
    }
    if (!policy.isDev) return false;
    return parsed.origin === DEV_APP_ORIGIN
      || (parsed.protocol === "ws:" && parsed.host === DEV_APP_HOST);
  }

  return true;
}

export function isAllowedSessionFrameRequest(
  details: Pick<OnBeforeRequestListenerDetails, "url" | "resourceType" | "webContents" | "webContentsId" | "frame"> & {
    referrer?: string;
  },
  policy: AppDocumentPolicy,
): boolean {
  try {
    if (isDevToolsUrl(details.url)) return isAllowedDevToolsRequest(details, policy);
    if (isAllowedMigrationNavigation(details.webContents, details.url, details.webContentsId)) return true;
    if (details.resourceType === "mainFrame") {
      return isTrustedAppDocument(details.url, policy);
    }
    if (details.resourceType === "subFrame") {
      const contents = details.webContents;
      const main = contents?.mainFrame ?? null;
      if (!contents || !main) return false;
      const mainUrl = main.url;
      if (!isTrustedAppDocument(mainUrl, policy)) return false;
      return allowedSubframe(details.url, mainUrl, details.frame, main, { allowBundledLocal: true });
    }
    return isAllowedSessionSubresourceRequest(
      { ...details, referrer: details.referrer ?? "" },
      policy,
    );
  } catch {
    return false;
  }
}

export function registerSessionNavigationLock(targetSession: Session, policy: AppDocumentPolicy): void {
  if (!targetSession?.webRequest?.onBeforeRequest || lockedSessions.has(targetSession)) return;
  lockedSessions.add(targetSession);
  // Register filterless onBeforeRequest so custom schemes (tungstn-app:, mxc:,
  // tungstn-media-*) are unconditionally intercepted without relying on Chromium's
  // URLPattern <all_urls> scheme mask.
  targetSession.webRequest.onBeforeRequest((details, callback) => {
    try {
      const allowed = isAllowedSessionFrameRequest(details, policy);
      if (allowed && isPrivilegedInternalUrl(details.url)) {
        recordAuthorizedProtocolRequest(details.method, details.url);
      }
      callback({ cancel: !allowed });
    } catch {
      callback({ cancel: true });
    }
  });
}

export function registerGlobalWebContentsNavigationLock(
  contents: WebContents,
  policy: AppDocumentPolicy,
  getMainWindow: () => BrowserWindow | null,
): void {
  if (contents.session) {
    registerSessionNavigationLock(contents.session, policy);
  }
  contents.on("will-attach-webview", event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: "deny" }));

  const isMainWindowContents = () => {
    const mainWin = getMainWindow();
    return Boolean(mainWin && !mainWin.isDestroyed?.() && mainWin.webContents === contents);
  };
  const isDevToolsContents = (url: string) => {
    if (!policy.isDev) return false;
    const mainWin = getMainWindow();
    const isAttachedDevTools = Boolean(
      mainWin
      && !mainWin.isDestroyed?.()
      && mainWin.webContents?.devToolsWebContents === contents,
    );
    if (isDevToolsUrl(url)) {
      const currentUrl = typeof contents.getURL === "function" ? contents.getURL() : "";
      return isAttachedDevTools || isDevToolsUrl(currentUrl);
    }
    return url === "about:blank" && isAttachedDevTools;
  };
  const mayLoad = (url: string, isMainFrame = true) =>
    isMainWindowContents()
    || isDevToolsContents(url)
    || isAllowedMigrationNavigation(contents, url, contents.id)
    || (isMainFrame && isAllowedScreenSharePickerNavigation(contents, url, contents.id));

  contents.on("will-frame-navigate", event => {
    if (mayLoad(event.url, event.isMainFrame !== false)) return;
    event.preventDefault();
  });
  contents.on("will-navigate", (event, legacyUrl) => {
    const targetUrl = event.url ?? legacyUrl;
    if (mayLoad(targetUrl, true)) return;
    event.preventDefault();
  });
  contents.on("will-redirect", event => {
    if (mayLoad(event.url, event.isMainFrame !== false)) return;
    event.preventDefault();
  });
  contents.on("did-start-navigation", details => {
    if (mayLoad(details.url, details.isMainFrame !== false)) {
      return;
    }
    contents.stop?.();
    if (!contents.isDestroyed?.()) {
      contents.close?.();
    }
  });
}

export function registerWindowNavigationGuards(win: BrowserWindow, policy: AppDocumentPolicy): void {
  const contents = win.webContents;
  if (guardedWebContents.has(contents)) return;
  guardedWebContents.add(contents);

  if (contents.session) {
    registerSessionNavigationLock(contents.session, policy);
  }

  // Electron's window-open callback has no initiating frame. External link
  // clicks in the app use the sender-validated open-external IPC channel.
  contents.setWindowOpenHandler(() => ({ action: "deny" }));

  const fallbackUrl = defaultAppDocumentUrl(policy);
  const initialUrl = typeof contents.getURL === "function" ? contents.getURL() : "";
  let lastTrustedAppUrl = isTrustedAppDocument(initialUrl, policy) ? initialUrl : fallbackUrl;
  let restoring = false;

  const currentUrl = () => (typeof contents.getURL === "function" ? contents.getURL() : "");

  const restoreTrustedAppDocument = () => {
    if (restoring || contents.isDestroyed?.()) return;
    restoring = true;
    const targetUrl = isTrustedAppDocument(lastTrustedAppUrl, policy) ? lastTrustedAppUrl : fallbackUrl;
    contents.navigationHistory?.clear?.();
    Promise.resolve(contents.loadURL?.(targetUrl))
      .catch(() => {})
      .finally(() => {
        restoring = false;
      });
  };

  const allowsFrame = (
    url: string,
    isMainFrame: boolean,
    frame: WebFrameMain | null,
    options: AllowedSubframeOptions,
  ) => isAllowedFrameNavigation(contents, url, isMainFrame, frame, policy, options);

  contents.on("will-frame-navigate", event => {
    if (allowsFrame(event.url, event.isMainFrame, event.frame, { initiator: event.initiator, allowBundledLocal: true })) {
      return;
    }
    event.preventDefault();
    try {
      if (event.isMainFrame && event.initiator === contents.mainFrame &&
          isTrustedAppDocument(contents.mainFrame.url, policy) && isAllowedExternalUrl(event.url)) {
        void shell.openExternal(event.url);
      }
    } catch {
      // Ignore frame inspection errors after blocking navigation.
    }
  });

  contents.on("will-navigate", (event, legacyUrl) => {
    const targetUrl = event.url ?? legacyUrl;
    if (!isTrustedAppDocument(targetUrl, policy)) {
      event.preventDefault();
    }
  });

  contents.on("will-redirect", event => {
    if (!allowsFrame(event.url, event.isMainFrame, event.frame, { allowBundledLocal: false })) {
      event.preventDefault();
    }
  });

  // Programmatic and CDP navigations (such as DevTools Page.navigate) bypass
  // will-navigate / will-frame-navigate. Stop them on start and restore the
  // trusted app document if a non-network scheme (data:, about:, file:) or
  // blocked error page commits anyway.
  contents.on("did-start-navigation", details => {
    if (!details.isMainFrame) return;
    if (isTrustedAppDocument(details.url, policy)) {
      lastTrustedAppUrl = details.url;
      return;
    }
    contents.stop?.();
    if (details.isSameDocument) {
      restoreTrustedAppDocument();
    }
  });

  contents.on("did-navigate", (_event, url) => {
    if (isTrustedAppDocument(url, policy)) {
      lastTrustedAppUrl = url;
      restoring = false;
      return;
    }
    restoreTrustedAppDocument();
  });

  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    if (isTrustedAppDocument(url, policy)) {
      lastTrustedAppUrl = url;
      return;
    }
    restoreTrustedAppDocument();
  });

  contents.on("did-fail-load", (_event, _errorCode, _errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || !validatedURL || isTrustedAppDocument(validatedURL, policy)) return;
    const activeUrl = currentUrl();
    if (activeUrl && !isTrustedAppDocument(activeUrl, policy)) {
      restoreTrustedAppDocument();
    }
  });
}
