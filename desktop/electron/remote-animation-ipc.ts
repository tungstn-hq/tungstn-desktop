import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { sniffMediaContentType } from "./media-protocol-utils";
import type {
  LoadRemoteAnimatedImageOptions,
  RemoteAnimatedImageFailureReason,
  RemoteAnimatedImageMimeType,
  RemoteAnimatedImageResult,
} from "./preload-api";
import {
  decodeRemoteImageBase64,
  MAX_REMOTE_IMAGE_BYTES,
} from "./remote-image-contract";

const MAX_ACTIVE_PREVIEWS = 4;
const MAX_QUEUED_PREVIEWS = 32;
const MAX_CACHE_ENTRIES = 96;
const MAX_CACHE_BYTES = 48 * 1024 * 1024;
const MAX_CACHEABLE_ENTRY_BYTES = 8 * 1024 * 1024;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_NEGATIVE_ENTRIES = 128;
const NEGATIVE_TTL_MS = 30_000;
const MAX_REQUEST_URL_CHARS = 8192;

const COMMAND_ERROR_CODE_TO_REASON = new Map<string, RemoteAnimatedImageFailureReason>([
  ["RemoteAnimatedImageUnsupportedScheme", "unsupported_scheme"],
  ["RemoteAnimatedImageInvalidUrl", "invalid_url"],
  ["RemoteAnimatedImageBlockedHost", "blocked_host"],
  ["RemoteAnimatedImageUnsupportedExtension", "unsupported_extension"],
  ["RemoteAnimatedImageRedirectBlocked", "redirect_blocked"],
  ["RemoteAnimatedImageHttpStatus", "http_status"],
  ["RemoteAnimatedImageTooLarge", "too_large"],
  ["RemoteAnimatedImageUnsupportedMime", "unsupported_mime"],
  ["RemoteAnimatedImageInvalidImageHeader", "invalid_image_header"],
  ["RemoteAnimatedImageFrameTooLarge", "frame_too_large"],
  ["RemoteAnimatedImageTooManyFrames", "too_many_frames"],
  ["RemoteAnimatedImageTotalPixelLimit", "total_pixel_limit"],
  ["RemoteAnimatedImageTimeout", "timeout"],
  ["RemoteAnimatedImageNetworkError", "network_error"],
]);

const DETERMINISTIC_FAILURE_REASONS = new Set<RemoteAnimatedImageFailureReason>([
  "invalid_url",
  "unsupported_scheme",
  "blocked_host",
  "unsupported_extension",
  "redirect_blocked",
  "too_large",
  "unsupported_mime",
  "invalid_image_header",
  "frame_too_large",
  "too_many_frames",
  "total_pixel_limit",
]);

const DETERMINISTIC_HTTP_STATUSES = new Set([400, 403, 404, 410]);

interface CachedPreview {
  bytes: Uint8Array;
  mimeType: RemoteAnimatedImageMimeType;
  size: number;
  expiresAt: number;
}

interface NegativeCacheEntry {
  reason: RemoteAnimatedImageFailureReason;
  expiresAt: number;
}

type SlotOutcome = "acquired" | "busy" | "cleared";

interface QueuedSlot {
  generation: number;
  grant: (outcome: SlotOutcome) => void;
}

export interface RemoteAnimationIpcController {
  clear(): void;
}

function parseOptions(rawOptions: unknown): LoadRemoteAnimatedImageOptions | null {
  if (rawOptions === undefined) return {};
  if (typeof rawOptions !== "object" || rawOptions === null || Array.isArray(rawOptions)) {
    return null;
  }
  const proto: unknown = Object.getPrototypeOf(rawOptions);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  if (Object.getOwnPropertySymbols(rawOptions).length > 0) {
    return null;
  }
  const record = rawOptions as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "bypassNegativeCache") {
      return null;
    }
  }
  const bypass = record.bypassNegativeCache;
  if (bypass !== undefined && typeof bypass !== "boolean") {
    return null;
  }
  return bypass === undefined ? {} : { bypassNegativeCache: bypass };
}

function canonicalizeRequestUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const hashIndex = trimmed.indexOf("#");
  if (hashIndex === -1) return trimmed;
  try {
    // Strip #fragment only when parseable as a URL, preserving raw authority/path
    // syntax (such as explicit :443 ports or backslashes) for Rust validation.
    new URL(trimmed);
    return trimmed.slice(0, hashIndex);
  } catch {
    return trimmed;
  }
}

function logRejection(reason: RemoteAnimatedImageFailureReason): void {
  console.debug("[remote-animation-ipc] remote animated image rejected", { reason });
}

function classifySidecarError(error: unknown): {
  reason: RemoteAnimatedImageFailureReason;
  retryable: boolean;
  cacheNegative: boolean;
} {
  let reason: RemoteAnimatedImageFailureReason = "unavailable";
  let httpStatusCode: number | null = null;
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; httpStatusCode?: unknown };
    if (typeof record.code === "string") {
      reason = COMMAND_ERROR_CODE_TO_REASON.get(record.code) ?? "unavailable";
    }
    if (typeof record.httpStatusCode === "number" && Number.isInteger(record.httpStatusCode)) {
      httpStatusCode = record.httpStatusCode;
    }
  }
  const deterministic =
    DETERMINISTIC_FAILURE_REASONS.has(reason)
    || (reason === "http_status" && httpStatusCode !== null && DETERMINISTIC_HTTP_STATUSES.has(httpStatusCode));
  return {
    reason,
    retryable: !deterministic,
    cacheNegative: deterministic,
  };
}

function cloneResult(result: RemoteAnimatedImageResult): RemoteAnimatedImageResult {
  if (!result.ok) return result;
  return {
    ok: true,
    bytes: Uint8Array.from(result.bytes),
    mimeType: result.mimeType,
  };
}

function sniffAnimatedImageMime(bytes: Buffer): RemoteAnimatedImageMimeType | null {
  const sniffed = sniffMediaContentType(bytes);
  return sniffed === "image/gif" || sniffed === "image/webp" ? sniffed : null;
}

export function registerRemoteAnimationIpc(
  isTrusted: (event: IpcMainInvokeEvent) => boolean,
  fetchImage: (url: string) => Promise<unknown>,
): RemoteAnimationIpcController {
  let active = 0;
  let cachedBytes = 0;
  let generation = 0;
  const queued: QueuedSlot[] = [];
  const inFlight = new Map<string, { promise: Promise<RemoteAnimatedImageResult>; shared: boolean }>();
  const cache = new Map<string, CachedPreview>();
  const negativeCache = new Map<string, NegativeCacheEntry>();

  const readCache = (url: string): RemoteAnimatedImageResult | null => {
    const entry = cache.get(url);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      cache.delete(url);
      cachedBytes -= entry.size;
      return null;
    }
    cache.delete(url);
    cache.set(url, entry);
    return {
      ok: true,
      bytes: Uint8Array.from(entry.bytes),
      mimeType: entry.mimeType,
    };
  };

  const writeCache = (
    url: string,
    bytes: Uint8Array,
    mimeType: RemoteAnimatedImageMimeType,
  ): void => {
    const size = bytes.byteLength;
    if (size === 0 || size > MAX_CACHEABLE_ENTRY_BYTES || size > MAX_CACHE_BYTES) {
      return;
    }
    const existing = cache.get(url);
    if (existing) {
      cache.delete(url);
      cachedBytes -= existing.size;
    }
    while (cache.size >= MAX_CACHE_ENTRIES || cachedBytes + size > MAX_CACHE_BYTES) {
      const oldest = cache.entries().next().value as [string, CachedPreview] | undefined;
      if (!oldest) break;
      cache.delete(oldest[0]);
      cachedBytes -= oldest[1].size;
    }
    cache.set(url, {
      bytes: Uint8Array.from(bytes),
      mimeType,
      size,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
    cachedBytes += size;
  };

  const readNegativeCache = (url: string): RemoteAnimatedImageResult | null => {
    const entry = negativeCache.get(url);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      negativeCache.delete(url);
      return null;
    }
    negativeCache.delete(url);
    negativeCache.set(url, entry);
    return { ok: false, reason: entry.reason, retryable: false };
  };

  const writeNegativeCache = (url: string, reason: RemoteAnimatedImageFailureReason): void => {
    if (negativeCache.has(url)) {
      negativeCache.delete(url);
    }
    while (negativeCache.size >= MAX_NEGATIVE_ENTRIES) {
      const oldest = negativeCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      negativeCache.delete(oldest);
    }
    negativeCache.set(url, { reason, expiresAt: Date.now() + NEGATIVE_TTL_MS });
  };

  const acquireSlot = (startGeneration: number): SlotOutcome | Promise<SlotOutcome> => {
    if (generation !== startGeneration) return "cleared";
    if (active < MAX_ACTIVE_PREVIEWS) {
      active += 1;
      return "acquired";
    }
    if (queued.length >= MAX_QUEUED_PREVIEWS) {
      return "busy";
    }
    return new Promise<SlotOutcome>(resolve => {
      queued.push({ generation: startGeneration, grant: resolve });
    });
  };

  const releaseSlot = (): void => {
    while (queued.length > 0) {
      const next = queued.shift()!;
      if (next.generation !== generation) {
        next.grant("cleared");
        continue;
      }
      next.grant("acquired");
      return;
    }
    active = Math.max(0, active - 1);
  };

  const fail = (
    url: string,
    startGeneration: number,
    reason: RemoteAnimatedImageFailureReason,
    retryable: boolean,
    cacheNegative: boolean,
  ): RemoteAnimatedImageResult => {
    if (generation !== startGeneration) {
      logRejection("cleared");
      return { ok: false, reason: "cleared", retryable: true };
    }
    if (cacheNegative) {
      writeNegativeCache(url, reason);
    }
    logRejection(reason);
    return { ok: false, reason, retryable };
  };

  const runLoad = async (
    canonicalUrl: string,
    startGeneration: number,
  ): Promise<RemoteAnimatedImageResult> => {
    const slot = acquireSlot(startGeneration);
    const outcome = typeof slot === "string" ? slot : await slot;
    if (outcome === "busy") {
      logRejection("queue_full");
      return { ok: false, reason: "queue_full", retryable: true };
    }
    if (outcome !== "acquired") {
      logRejection("cleared");
      return { ok: false, reason: "cleared", retryable: true };
    }

    try {
      if (generation !== startGeneration) {
        logRejection("cleared");
        return { ok: false, reason: "cleared", retryable: true };
      }

      let response: unknown;
      try {
        response = await fetchImage(canonicalUrl);
      } catch (error) {
        const classified = classifySidecarError(error);
        return fail(
          canonicalUrl,
          startGeneration,
          classified.reason,
          classified.retryable,
          classified.cacheNegative,
        );
      }

      if (generation !== startGeneration) {
        logRejection("cleared");
        return { ok: false, reason: "cleared", retryable: true };
      }

      if (
        !response
        || typeof response !== "object"
        || !("data" in response)
        || typeof (response as { data?: unknown }).data !== "string"
      ) {
        return fail(canonicalUrl, startGeneration, "unavailable", true, false);
      }

      let decoded: Buffer;
      try {
        decoded = decodeRemoteImageBase64((response as { data: string }).data);
      } catch {
        return fail(canonicalUrl, startGeneration, "too_large", false, true);
      }

      if (decoded.byteLength > MAX_REMOTE_IMAGE_BYTES) {
        return fail(canonicalUrl, startGeneration, "too_large", false, true);
      }
      if (decoded.byteLength === 0) {
        return fail(canonicalUrl, startGeneration, "unsupported_mime", false, true);
      }

      const mimeType = sniffAnimatedImageMime(decoded);
      if (!mimeType) {
        return fail(canonicalUrl, startGeneration, "unsupported_mime", false, true);
      }

      const bytes = Uint8Array.from(decoded);
      negativeCache.delete(canonicalUrl);
      writeCache(canonicalUrl, bytes, mimeType);
      return { ok: true, bytes, mimeType };
    } finally {
      releaseSlot();
    }
  };

  const clear = (): void => {
    generation += 1;
    cache.clear();
    cachedBytes = 0;
    negativeCache.clear();
    inFlight.clear();
    while (queued.length > 0) {
      queued.shift()?.grant("cleared");
    }
  };

  registerAllowedIpcHandler(
    ipcMain.handle.bind(ipcMain),
    "load-remote-animated-image",
    async (event, raw: unknown, rawOptions?: unknown): Promise<RemoteAnimatedImageResult> => {
      const options = parseOptions(rawOptions);
      if (
        !isTrusted(event)
        || typeof raw !== "string"
        || raw.length === 0
        || raw.length > MAX_REQUEST_URL_CHARS
        || options === null
      ) {
        throw new Error("Invalid image request");
      }

      const canonicalUrl = canonicalizeRequestUrl(raw);
      const cached = readCache(canonicalUrl);
      if (cached) return cached;

      if (options.bypassNegativeCache === true) {
        negativeCache.delete(canonicalUrl);
      } else {
        const negative = readNegativeCache(canonicalUrl);
        if (negative) return negative;
      }

      const existing = inFlight.get(canonicalUrl);
      if (existing) {
        existing.shared = true;
        return cloneResult(await existing.promise);
      }

      if (active >= MAX_ACTIVE_PREVIEWS && queued.length >= MAX_QUEUED_PREVIEWS) {
        logRejection("queue_full");
        return { ok: false, reason: "queue_full", retryable: true };
      }

      const startGeneration = generation;
      const entry = { promise: runLoad(canonicalUrl, startGeneration), shared: false };
      inFlight.set(canonicalUrl, entry);
      try {
        const result = await entry.promise;
        return entry.shared ? cloneResult(result) : result;
      } finally {
        if (inFlight.get(canonicalUrl) === entry) {
          inFlight.delete(canonicalUrl);
        }
      }
    },
  );

  return { clear };
}
