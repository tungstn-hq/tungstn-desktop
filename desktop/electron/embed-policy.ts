import type {
  App,
  BrowserWindow,
  OnBeforeSendHeadersListenerDetails,
  OnHeadersReceivedListenerDetails,
  Session,
} from "electron";
import {
  APP_ORIGIN,
  APP_SCHEME,
  DEV_APP_ORIGIN,
  isTrustedAppDocument,
  isTrustedAppFrame,
  type AppDocumentPolicy,
} from "./security";

export const YOUTUBE_EMBED_ORIGIN = "https://www.youtube-nocookie.com";
export const VIMEO_EMBED_ORIGIN = "https://player.vimeo.com";
export const SPOTIFY_EMBED_ORIGIN = "https://open.spotify.com";
export const SOUNDCLOUD_EMBED_ORIGIN = "https://w.soundcloud.com";
export const YOUTUBE_EMBED_REFERER = "https://tungstn.io/";
// Appended to third-party subFrame responses (intersected with provider CSP) to block
// nested http(s)/blob/data frames, plugins, form submissions, and base-tag hijacking;
// about:srcdoc frames are additionally blocked at navigation time by window-navigation.ts.
export const EMBED_SUBFRAME_CSP = "frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export const EMBED_SUBFRAME_REFERRER_POLICY = "strict-origin-when-cross-origin";
export const EMBED_SUBFRAME_PERMISSIONS_POLICY = [
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "display-capture=()",
  "encrypted-media=()",
  "hid=()",
  "usb=()",
  "serial=()",
  "bluetooth=()",
  "midi=()",
  "clipboard-read=()",
  "clipboard-write=()",
  "publickey-credentials-get=()",
  "screen-wake-lock=()",
  "idle-detection=()",
  "browsing-topics=()",
].join(", ");

const MAX_EMBED_URL_LENGTH = 2048;
const MAX_EMBED_QUERY_LENGTH = 256;
const MAX_SOUNDCLOUD_EMBED_QUERY_LENGTH = 384;
const DISALLOWED_URL_CHARS_RE = /[\u0000-\u0020\u007f-\u009f\\]|\s/;
const YOUTUBE_EMBED_PATH_RE = /^\/embed\/[a-zA-Z0-9_-]{11}$/;
const ALLOWED_YOUTUBE_QUERY_KEYS = new Set(["autoplay", "rel", "modestbranding", "start"]);
const START_PARAM_RE = /^[1-9]\d{0,6}$/;

const VIMEO_EMBED_PATH_RE = /^\/video\/[1-9]\d{0,15}$/;
const ALLOWED_VIMEO_QUERY_KEYS = new Set(["h", "autoplay", "dnt"]);
const VIMEO_HASH_RE = /^[a-fA-F0-9]{1,32}$/;

const SPOTIFY_EMBED_PATH_RE = /^\/embed\/(track|album|playlist|episode|show|artist)\/[a-zA-Z0-9]{1,64}$/;

const SOUNDCLOUD_API_ORIGIN = "https://api.soundcloud.com";
const SOUNDCLOUD_API_PATH_RE = /^\/(tracks|playlists)\/[1-9]\d{0,15}$/;
const SOUNDCLOUD_SECRET_TOKEN_RE = /^s-[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_SOUNDCLOUD_QUERY_KEYS = new Set([
  "url",
  "auto_play",
  "visual",
  "hide_related",
  "show_comments",
  "show_user",
  "show_reposts",
  "show_teaser",
  "show_artwork",
]);

const ALL_NETWORK_URL_FILTER = ["https://*/*", "http://*/*", "wss://*/*", "ws://*/*"];

const LOW_ENTROPY_SEC_CH_HEADERS = new Set([
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
]);

const STRIPPED_REQUEST_HEADERS = new Set([
  "x-client-data",
  "cookie",
  "device-memory",
  "dpr",
  "viewport-width",
  "width",
  "rtt",
  "downlink",
  "ect",
  "save-data",
]);

const STRIP_RESPONSE_HEADERS = new Set([
  "accept-ch",
  "critical-ch",
  "set-cookie",
  "nel",
  "report-to",
  "reporting-endpoints",
  "alt-svc",
  "content-security-policy-report-only",
]);

const REFERER_HEADER_NAMES = new Set(["referer"]);
const EMBED_ACCEPT_LANGUAGE = "en-US,en;q=0.9";
const APP_PROTOCOL = `${APP_SCHEME}:`;
const configuredSessions = new WeakSet<Session>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseCleanEmbedUrl(rawUrl: string): URL | null {
  if (
    typeof rawUrl !== "string"
    || rawUrl.length === 0
    || rawUrl.length > MAX_EMBED_URL_LENGTH
    || DISALLOWED_URL_CHARS_RE.test(rawUrl)
  ) {
    return null;
  }

  if (rawUrl.slice(0, 8).toLowerCase() !== "https://") {
    return null;
  }

  const afterScheme = rawUrl.slice(8);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (
    authority.length === 0
    || authority.includes("@")
    || authority.includes(":")
    || authority.startsWith(".")
    || authority.endsWith(".")
    || authority.includes("..")
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== "https:"
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.port !== ""
    || parsed.hash !== ""
    || parsed.hostname.endsWith(".")
  ) {
    return null;
  }

  return parsed;
}

export function isAllowedYouTubeEmbedUrl(rawUrl: string): boolean {
  const parsed = parseCleanEmbedUrl(rawUrl);
  if (!parsed) return false;

  if (parsed.origin !== YOUTUBE_EMBED_ORIGIN) return false;
  if (!YOUTUBE_EMBED_PATH_RE.test(parsed.pathname)) return false;
  if (parsed.search.length > MAX_EMBED_QUERY_LENGTH) return false;

  const seenKeys = new Set<string>();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!ALLOWED_YOUTUBE_QUERY_KEYS.has(key) || seenKeys.has(key)) return false;
    seenKeys.add(key);
    if (key === "start") {
      if (!START_PARAM_RE.test(value)) return false;
    } else if (value !== "0" && value !== "1") {
      return false;
    }
  }

  return true;
}

export function isAllowedVimeoEmbedUrl(rawUrl: string): boolean {
  const parsed = parseCleanEmbedUrl(rawUrl);
  if (!parsed) return false;

  if (parsed.origin !== VIMEO_EMBED_ORIGIN) return false;
  if (!VIMEO_EMBED_PATH_RE.test(parsed.pathname)) return false;
  if (parsed.search.length > MAX_EMBED_QUERY_LENGTH) return false;

  const seenKeys = new Set<string>();
  let hasDnt = false;
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!ALLOWED_VIMEO_QUERY_KEYS.has(key) || seenKeys.has(key)) return false;
    seenKeys.add(key);
    if (key === "dnt") {
      if (value !== "1") return false;
      hasDnt = true;
    } else if (key === "autoplay") {
      if (value !== "0" && value !== "1") return false;
    } else if (key === "h") {
      if (!VIMEO_HASH_RE.test(value)) return false;
    }
  }

  return hasDnt;
}

export function isAllowedSpotifyEmbedUrl(rawUrl: string): boolean {
  const parsed = parseCleanEmbedUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.origin !== SPOTIFY_EMBED_ORIGIN) return false;
  if (!SPOTIFY_EMBED_PATH_RE.test(parsed.pathname)) return false;
  return parsed.search === "";
}

function isAllowedSoundCloudInnerUrl(rawInner: string): boolean {
  const inner = parseCleanEmbedUrl(rawInner);
  if (!inner) return false;
  if (inner.origin !== SOUNDCLOUD_API_ORIGIN) return false;
  if (!SOUNDCLOUD_API_PATH_RE.test(inner.pathname)) return false;
  if (inner.search.length > 128) return false;

  const seenInnerKeys = new Set<string>();
  for (const [key, value] of inner.searchParams.entries()) {
    if (key !== "secret_token" || seenInnerKeys.has(key)) return false;
    seenInnerKeys.add(key);
    if (!SOUNDCLOUD_SECRET_TOKEN_RE.test(value)) return false;
  }
  return true;
}

export function isAllowedSoundCloudEmbedUrl(rawUrl: string): boolean {
  const parsed = parseCleanEmbedUrl(rawUrl);
  if (!parsed) return false;
  if (parsed.origin !== SOUNDCLOUD_EMBED_ORIGIN) return false;
  if (parsed.pathname !== "/player/") return false;
  if (parsed.search.length > MAX_SOUNDCLOUD_EMBED_QUERY_LENGTH) return false;

  const seenKeys = new Set<string>();
  let hasUrl = false;
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!ALLOWED_SOUNDCLOUD_QUERY_KEYS.has(key) || seenKeys.has(key)) return false;
    seenKeys.add(key);
    if (key === "url") {
      if (!isAllowedSoundCloudInnerUrl(value)) return false;
      hasUrl = true;
    } else if (value !== "true" && value !== "false") {
      return false;
    }
  }
  return hasUrl;
}

export function isAllowedEmbedUrl(rawUrl: string): boolean {
  return isAllowedYouTubeEmbedUrl(rawUrl)
    || isAllowedVimeoEmbedUrl(rawUrl)
    || isAllowedSpotifyEmbedUrl(rawUrl)
    || isAllowedSoundCloudEmbedUrl(rawUrl);
}

function isMainFrameRequest(
  details: Pick<
    OnBeforeSendHeadersListenerDetails | OnHeadersReceivedListenerDetails,
    "url" | "resourceType" | "webContents" | "webContentsId" | "frame"
  >,
  getMainWindow: () => BrowserWindow | null,
  policy: AppDocumentPolicy,
): boolean {
  try {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
      return false;
    }
    if (details.webContents !== mainWindow.webContents) return false;
    if (typeof details.webContentsId === "number" && details.webContentsId !== mainWindow.webContents.id) {
      return false;
    }
    if (details.resourceType === "mainFrame") {
      return isTrustedAppDocument(details.url, policy);
    }
    if (details.resourceType === "subFrame") {
      return false;
    }
    const mainFrame = mainWindow.webContents.mainFrame;
    if (!isTrustedAppFrame(mainFrame, mainWindow, policy)) return false;
    const frame = details.frame;
    return Boolean(
      frame
      && !frame.isDestroyed()
      && !frame.detached
      && frame === mainFrame,
    );
  } catch {
    return false;
  }
}

export function isAllowedYouTubeEmbedSubframeRequest(
  details: Pick<
    OnBeforeSendHeadersListenerDetails,
    "url" | "method" | "resourceType" | "webContents" | "webContentsId" | "frame"
  >,
  getMainWindow: () => BrowserWindow | null,
  policy: AppDocumentPolicy,
): boolean {
  if (details.resourceType !== "subFrame") return false;
  if (details.method !== "GET" && details.method !== "HEAD") return false;
  if (!isAllowedYouTubeEmbedUrl(details.url)) return false;

  try {
    const mainWindow = getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
      return false;
    }
    if (details.webContents !== mainWindow.webContents) return false;
    if (typeof details.webContentsId === "number" && details.webContentsId !== mainWindow.webContents.id) {
      return false;
    }
    const mainFrame = mainWindow.webContents.mainFrame;
    if (!isTrustedAppFrame(mainFrame, mainWindow, policy)) return false;
    const frame = details.frame;
    return Boolean(
      frame
      && !frame.isDestroyed()
      && !frame.detached
      && frame !== mainFrame
      && frame.parent === mainFrame,
    );
  } catch {
    return false;
  }
}

function shouldStripThirdPartyRequestHeader(headerName: string): boolean {
  const lower = headerName.toLowerCase();
  if (STRIPPED_REQUEST_HEADERS.has(lower)) return true;
  if (lower.startsWith("sec-ch-") && !LOW_ENTROPY_SEC_CH_HEADERS.has(lower)) {
    return true;
  }
  return false;
}

function stripThirdPartyRequestHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (shouldStripThirdPartyRequestHeader(key)) continue;
    next[key] = value;
  }
  return next;
}

export function deleteHeadersCaseInsensitive<T>(
  headers: Record<string, T>,
  names: ReadonlySet<string>,
): { headers: Record<string, T>; changed: boolean } {
  const next: Record<string, T> = {};
  let changed = false;

  for (const [key, value] of Object.entries(headers)) {
    if (names.has(key.toLowerCase())) {
      changed = true;
      continue;
    }
    next[key] = value;
  }

  return { headers: next, changed };
}

export function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  canonicalName: string,
  value: string,
): Record<string, string> {
  const targetLower = canonicalName.toLowerCase();
  const next: Record<string, string> = {};

  for (const [key, existing] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLower) continue;
    next[key] = existing;
  }

  next[canonicalName] = value;
  return next;
}

function appendResponseHeaderCaseInsensitive(
  headers: Record<string, string[]>,
  canonicalName: string,
  value: string,
): Record<string, string[]> {
  const targetLower = canonicalName.toLowerCase();
  const next: Record<string, string[]> = {};
  const existingValues: string[] = [];

  for (const [key, values] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLower) {
      existingValues.push(...values);
      continue;
    }
    next[key] = values;
  }

  next[canonicalName] = [...existingValues, value];
  return next;
}

function setResponseHeaderCaseInsensitive(
  headers: Record<string, string[]>,
  canonicalName: string,
  value: string,
): Record<string, string[]> {
  const targetLower = canonicalName.toLowerCase();
  const next: Record<string, string[]> = {};

  for (const [key, values] of Object.entries(headers)) {
    if (key.toLowerCase() === targetLower) continue;
    next[key] = values;
  }

  next[canonicalName] = [value];
  return next;
}

export function isInternalAppReferer(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === APP_PROTOCOL || parsed.origin === DEV_APP_ORIGIN;
  } catch {
    const lower = trimmed.toLowerCase();
    return lower.startsWith(APP_PROTOCOL)
      || lower === DEV_APP_ORIGIN
      || lower.startsWith(`${DEV_APP_ORIGIN}/`);
  }
}

function scrubCrossOriginRefererValue(refererValue: string, requestUrlRaw: string): string | null {
  const trimmed = refererValue.trim();
  if (!trimmed) return null;
  try {
    const refererUrl = new URL(trimmed);
    const requestUrl = new URL(requestUrlRaw);
    if (refererUrl.protocol !== "http:" && refererUrl.protocol !== "https:") return null;
    if (refererUrl.origin === "null") return null;
    if (
      refererUrl.protocol === "https:"
      && (requestUrl.protocol === "http:" || requestUrl.protocol === "ws:")
    ) {
      return null;
    }
    if (refererUrl.origin === requestUrl.origin) {
      return trimmed;
    }
    return `${refererUrl.origin}/`;
  } catch {
    return null;
  }
}

function sanitizeThirdPartyReferer(
  headers: Record<string, string>,
  requestUrlRaw: string,
): Record<string, string> {
  let refererValue: string | null = null;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "referer") continue;
    if (isInternalAppReferer(value)) {
      return deleteHeadersCaseInsensitive(headers, REFERER_HEADER_NAMES).headers;
    }
    if (refererValue === null && value.trim().length > 0) {
      refererValue = value;
    }
  }

  if (refererValue === null) {
    return deleteHeadersCaseInsensitive(headers, REFERER_HEADER_NAMES).headers;
  }

  const sanitized = scrubCrossOriginRefererValue(refererValue, requestUrlRaw);
  if (sanitized === null) {
    return deleteHeadersCaseInsensitive(headers, REFERER_HEADER_NAMES).headers;
  }
  return setHeaderCaseInsensitive(headers, "Referer", sanitized);
}

export function sanitizeSessionUserAgent(rawUa: string, appName?: string): string {
  let cleaned = rawUa.replace(/(?:^|\s+)tungstn(?:[- ]?desktop)?\/\S+/gi, "");

  const trimmedAppName = appName?.trim();
  if (trimmedAppName && trimmedAppName.toLowerCase() !== "electron") {
    cleaned = cleaned.replace(
      new RegExp(`(?:^|\\s+)${escapeRegExp(trimmedAppName)}\\/\\S+`, "gi"),
      "",
    );
  }

  return cleaned
    .replace(/Chrome\/(\d+)\.\d+\.\d+\.\d+/g, "Chrome/$1.0.0.0")
    .replace(/\bElectron\/(\d+)(?:\.\S*)?/g, "Electron/$1.0.0")
    .replace(/\s+/g, " ")
    .trim();
}

export function configureSessionPrivacyUserAgent(
  targetSession: Session,
  appRef: Pick<App, "getName" | "userAgentFallback">,
): string {
  const cleanUa = sanitizeSessionUserAgent(targetSession.getUserAgent(), appRef.getName());
  // Set both userAgentFallback and session UA so cross-origin OOPIFs (such as
  // YouTube and Vimeo embed iframes) also inherit the reduced User-Agent.
  // Keep a major-only Electron/<major>.0.0 token (while stripping app tokens and
  // minor/patch versions) so YouTube's BotGuard/SABR attestation does not reject
  // Electron's unbranded Chromium runtime past the 60-second grace buffer.
  // Intentionally omit the second acceptLanguages argument so navigator.languages
  // continues to reflect the OS locale for first-launch UI language auto-detection.
  appRef.userAgentFallback = cleanUa;
  targetSession.setUserAgent(cleanUa);
  return cleanUa;
}

// Sole owner of `onBeforeSendHeaders` and `onHeadersReceived` on `session.defaultSession`.
// Electron supports only one listener per webRequest hook on a given Session; a second
// registration would silently overwrite the first.
export function registerEmbedNetworkPolicy(
  targetSession: Session,
  getMainWindow: () => BrowserWindow | null,
  policy: AppDocumentPolicy,
): void {
  if (
    !targetSession?.webRequest?.onBeforeSendHeaders
    || !targetSession?.webRequest?.onHeadersReceived
    || configuredSessions.has(targetSession)
  ) {
    return;
  }
  configuredSessions.add(targetSession);

  targetSession.webRequest.onBeforeSendHeaders(
    { urls: ALL_NETWORK_URL_FILTER },
    (details, callback) => {
      if (isMainFrameRequest(details, getMainWindow, policy)) {
        callback({});
        return;
      }

      try {
        let nextHeaders = stripThirdPartyRequestHeaders(details.requestHeaders ?? {});
        nextHeaders = setHeaderCaseInsensitive(
          nextHeaders,
          "Accept-Language",
          EMBED_ACCEPT_LANGUAGE,
        );

        if (isAllowedYouTubeEmbedSubframeRequest(details, getMainWindow, policy)) {
          nextHeaders = setHeaderCaseInsensitive(
            nextHeaders,
            "Referer",
            YOUTUBE_EMBED_REFERER,
          );
        } else {
          nextHeaders = sanitizeThirdPartyReferer(nextHeaders, details.url);
        }

        callback({ requestHeaders: nextHeaders });
      } catch {
        // Fail closed for all non-main-frame HTTP(S) requests.
        callback({ cancel: true });
      }
    },
  );

  targetSession.webRequest.onHeadersReceived(
    { urls: ALL_NETWORK_URL_FILTER },
    (details, callback) => {
      if (isMainFrameRequest(details, getMainWindow, policy)) {
        callback({});
        return;
      }

      try {
        const isSubframe = details.resourceType === "subFrame";
        if (!details.responseHeaders && !isSubframe) {
          callback({});
          return;
        }

        const stripped = deleteHeadersCaseInsensitive(
          details.responseHeaders ?? {},
          STRIP_RESPONSE_HEADERS,
        );
        let nextHeaders = stripped.headers;
        let changed = stripped.changed;

        if (isSubframe) {
          nextHeaders = appendResponseHeaderCaseInsensitive(
            nextHeaders,
            "Content-Security-Policy",
            EMBED_SUBFRAME_CSP,
          );
          nextHeaders = setResponseHeaderCaseInsensitive(
            nextHeaders,
            "Referrer-Policy",
            EMBED_SUBFRAME_REFERRER_POLICY,
          );
          nextHeaders = setResponseHeaderCaseInsensitive(
            nextHeaders,
            "Permissions-Policy",
            EMBED_SUBFRAME_PERMISSIONS_POLICY,
          );
          changed = true;
        }

        callback(changed ? { responseHeaders: nextHeaders } : {});
      } catch {
        // Fail closed for all non-main-frame HTTP(S) responses.
        callback({ cancel: true });
      }
    },
  );
}

export async function clearThirdPartySessionData(
  targetSession: Session,
  policy: AppDocumentPolicy,
): Promise<void> {
  // Node's WHATWG URL#origin returns "null" for custom schemes; construct the
  // registered app origin explicitly for packaged builds.
  const appOrigin = policy.isDev ? DEV_APP_ORIGIN : APP_ORIGIN;
  await targetSession.clearData({
    excludeOrigins: [appOrigin],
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
}
