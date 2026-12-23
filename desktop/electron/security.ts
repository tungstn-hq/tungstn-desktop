import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents, WebFrameMain } from "electron";

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:", "matrix:"]);
export const APP_SCHEME = "tungstn-app";
export const APP_HOST = "renderer";
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const APP_DOCUMENT_URL = `${APP_ORIGIN}/index.html`;
export const DEV_APP_URL = "http://localhost:5173";
export const DEV_APP_ORIGIN = new URL(DEV_APP_URL).origin;
const ALLOWED_AUDIO_EXTENSIONS = new Set([".ogg", ".mp3", ".wav", ".flac", ".m4a"]);
export const MAX_CUSTOM_AUDIO_FILE_BYTES = 8 * 1024 * 1024;

function parseUrl(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

export function isAllowedExternalUrl(rawUrl: string): boolean {
  const parsed = parseUrl(rawUrl);
  if (!parsed) return false;
  return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol);
}

export interface AppDocumentPolicy {
  isDev: boolean;
}

export function isTrustedAppDocument(rawUrl: string, policy: AppDocumentPolicy): boolean {
  const parsed = parseUrl(rawUrl);
  if (!parsed) return false;

  if (policy.isDev) {
    const expected = new URL(DEV_APP_URL);
    return parsed.origin === expected.origin && parsed.pathname === expected.pathname &&
      !parsed.username && !parsed.password;
  }
  parsed.hash = "";
  return parsed.href === APP_DOCUMENT_URL;
}

export function isTrustedAppFrame(
  frame: WebFrameMain | null | undefined,
  win: BrowserWindow | null,
  policy: AppDocumentPolicy,
): boolean {
  try {
    return Boolean(win && !win.isDestroyed() && !win.webContents.isDestroyed() &&
      frame && !frame.isDestroyed() && !frame.detached && frame === win.webContents.mainFrame &&
      isTrustedAppDocument(frame.url, policy));
  } catch {
    // Accessing a frame that disappeared during navigation can throw.
    return false;
  }
}

export function createAppSenderValidator(
  getMainWindow: () => BrowserWindow | null,
  policy: AppDocumentPolicy,
): (event: IpcMainEvent | IpcMainInvokeEvent) => boolean {
  return (event) => {
    try {
      const win = getMainWindow();
      return isTrustedAppFrame(event.senderFrame, win, policy) && event.sender === win?.webContents;
    } catch {
      return false;
    }
  };
}

export function isTrustedAppPermissionRequest(
  sender: WebContents | null,
  details: { isMainFrame: boolean; requestingUrl?: string },
  win: BrowserWindow | null,
  policy: AppDocumentPolicy,
): boolean {
  if (!details.isMainFrame || !details.requestingUrl || !isTrustedAppDocument(details.requestingUrl, policy)) return false;
  try {
    return Boolean(sender && sender === win?.webContents &&
      isTrustedAppFrame(sender.mainFrame, win, policy));
  } catch {
    return false;
  }
}

export interface TrustedProtocolRequestOptions {
  sameOriginOnly?: boolean;
}

const AUTHORIZED_PROTOCOL_GRANT_TTL_MS = 15_000;
const MAX_AUTHORIZED_PROTOCOL_GRANT_KEYS = 4096;
const MAX_GRANTS_PER_KEY = 64;
const authorizedProtocolGrants = new Map<string, number[]>();

function normalizeProtocolGrantKey(method: string | undefined, rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return null;
  const parsed = parseUrl(rawUrl);
  if (!parsed) return null;
  parsed.hash = "";
  const normalizedMethod = typeof method === "string" && method.trim().length > 0
    ? method.trim().toUpperCase()
    : "GET";
  return `${normalizedMethod} ${parsed.href}`;
}

function pruneExpiredProtocolGrants(nowMs: number): void {
  for (const [key, expirations] of authorizedProtocolGrants.entries()) {
    const active = expirations.filter((expiresAt) => expiresAt > nowMs);
    if (active.length === 0) {
      authorizedProtocolGrants.delete(key);
    } else if (active.length !== expirations.length) {
      authorizedProtocolGrants.set(key, active);
    }
  }
}

export function recordAuthorizedProtocolRequest(
  method: string | undefined,
  rawUrl: string,
  nowMs: number = Date.now(),
): void {
  const key = normalizeProtocolGrantKey(method, rawUrl);
  if (!key) return;
  pruneExpiredProtocolGrants(nowMs);
  if (!authorizedProtocolGrants.has(key) && authorizedProtocolGrants.size >= MAX_AUTHORIZED_PROTOCOL_GRANT_KEYS) {
    const oldestKey = authorizedProtocolGrants.keys().next().value;
    if (oldestKey !== undefined) {
      authorizedProtocolGrants.delete(oldestKey);
    }
  }
  const existing = authorizedProtocolGrants.get(key) ?? [];
  if (existing.length >= MAX_GRANTS_PER_KEY) {
    existing.shift();
  }
  existing.push(nowMs + AUTHORIZED_PROTOCOL_GRANT_TTL_MS);
  authorizedProtocolGrants.set(key, existing);
}

export function consumeAuthorizedProtocolRequest(
  method: string | undefined,
  rawUrl: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  const key = normalizeProtocolGrantKey(method, rawUrl);
  if (!key) return false;
  const existing = authorizedProtocolGrants.get(key);
  if (!existing || existing.length === 0) return false;

  while (existing.length > 0) {
    const expiresAt = existing.shift()!;
    if (expiresAt > nowMs) {
      if (existing.length === 0) {
        authorizedProtocolGrants.delete(key);
      }
      return true;
    }
  }

  authorizedProtocolGrants.delete(key);
  return false;
}

export function clearAuthorizedProtocolRequests(): void {
  authorizedProtocolGrants.clear();
}

function isTrustedOriginValue(origin: string, policy: AppDocumentPolicy): boolean {
  if (origin === APP_ORIGIN) return true;
  return policy.isDev && origin === DEV_APP_ORIGIN;
}

export function extractNormalizedUrlOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const candidate = trimmed.toLowerCase().startsWith("blob:") ? trimmed.slice(5) : trimmed;
  const parsed = parseUrl(candidate);
  if (!parsed) return null;
  if (parsed.protocol === `${APP_SCHEME}:`) {
    if (parsed.username || parsed.password || parsed.port || !parsed.host) return null;
    return `${parsed.protocol}//${parsed.host}`;
  }
  return parsed.origin === "null" ? null : parsed.origin;
}

function isVerifiedMainFrameDocumentNavigation(request: Request): boolean {
  const rawSecFetchMode = request.headers.get("sec-fetch-mode");
  const rawSecFetchDest = request.headers.get("sec-fetch-dest");

  if (rawSecFetchMode !== null || rawSecFetchDest !== null) {
    return rawSecFetchMode?.trim().toLowerCase() === "navigate"
      && rawSecFetchDest?.trim().toLowerCase() === "document";
  }

  return request.mode === "navigate" && request.destination === "document";
}

export function isTrustedProtocolRequest(
  request: Request,
  policy: AppDocumentPolicy = { isDev: false },
  options: TrustedProtocolRequestOptions = {},
): boolean {
  const sameOriginOnly = options.sameOriginOnly ?? true;
  let hasVerifiedTrustedProvenance = false;

  const rawOrigin = request.headers.get("origin");
  if (rawOrigin !== null) {
    const normalizedOrigin = rawOrigin.trim();
    if (!isTrustedOriginValue(normalizedOrigin, policy)) {
      return false;
    }
    hasVerifiedTrustedProvenance = true;
  }

  const refererHeader = request.headers.get("referer");
  let rawReferer: string | null = null;
  if (refererHeader !== null) {
    const trimmedHeader = refererHeader.trim();
    if (trimmedHeader.length > 0) {
      rawReferer = trimmedHeader;
    }
  } else if (typeof request.referrer === "string") {
    const trimmedProp = request.referrer.trim();
    if (trimmedProp.length > 0 && trimmedProp !== "about:client" && trimmedProp !== "no-referrer") {
      rawReferer = trimmedProp;
    }
  }

  if (rawReferer !== null) {
    const refererOrigin = extractNormalizedUrlOrigin(rawReferer);
    if (!refererOrigin || !isTrustedOriginValue(refererOrigin, policy)) {
      return false;
    }
    hasVerifiedTrustedProvenance = true;
  }

  const rawSecFetchSite = request.headers.get("sec-fetch-site");
  if (rawSecFetchSite !== null) {
    const normalizedSite = rawSecFetchSite.trim().toLowerCase();
    if (normalizedSite === "same-origin") {
      consumeAuthorizedProtocolRequest(request.method, request.url);
      return true;
    }
    if (normalizedSite === "none") {
      if (!sameOriginOnly || !isVerifiedMainFrameDocumentNavigation(request)) {
        return false;
      }
      consumeAuthorizedProtocolRequest(request.method, request.url);
      return true;
    }
    if (!sameOriginOnly && (normalizedSite === "cross-site" || normalizedSite === "same-site")) {
      // Legitimate cross-scheme <img>/<video> loads under Referrer-Policy: same-origin
      // with corsEnabled: false may omit Origin/Referer; require either trusted header
      // provenance or a single-use grant minted by filterless webRequest.onBeforeRequest.
      const hasSessionGrant = consumeAuthorizedProtocolRequest(request.method, request.url);
      return hasVerifiedTrustedProvenance || hasSessionGrant;
    }
    return false;
  }

  if (hasVerifiedTrustedProvenance) {
    consumeAuthorizedProtocolRequest(request.method, request.url);
    return true;
  }

  // Never fail open when Origin, Referer, and Sec-Fetch-Site are all absent.
  // Require either a single-use grant from filterless webRequest.onBeforeRequest
  // (which verifies Chromium's authoritative WebFrameMain) or, for tungstn-app:
  // document loads, verified navigate/document Fetch metadata.
  if (consumeAuthorizedProtocolRequest(request.method, request.url)) {
    return true;
  }
  if (sameOriginOnly && isVerifiedMainFrameDocumentNavigation(request)) {
    return true;
  }

  return false;
}

export function isAllowedCustomAudioFile(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  const normalized = trimmed.toLowerCase();
  for (const extension of ALLOWED_AUDIO_EXTENSIONS) {
    if (normalized.endsWith(extension)) return true;
  }
  return false;
}

export interface SessionBackgroundNetworkingTarget {
  setSpellCheckerEnabled?: (enable: boolean) => void;
  setSpellCheckerLanguages?: (languages: string[]) => void;
}

export function disableSessionBackgroundNetworking(
  targetSession: SessionBackgroundNetworkingTarget | null | undefined,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!targetSession) return;
  // Disable Electron's spellchecker on every session. On Windows and Linux,
  // also clear the language list because webPreferences.spellcheck: false alone
  // does not prevent .bdic dictionary fetches from redirector.gvt1.com
  // (electron/electron#22995). macOS uses the OS NSSpellChecker and rejects
  // setSpellCheckerLanguages().
  targetSession.setSpellCheckerEnabled?.(false);
  if (platform !== "darwin") {
    targetSession.setSpellCheckerLanguages?.([]);
  }
}
