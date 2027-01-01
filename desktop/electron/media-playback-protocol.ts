import {
  decodeBoundedBase64,
  decodeRemoteImageBase64,
  MAX_EMOTICON_BYTES,
} from "./remote-image-contract";
import { protocol } from "electron";
import { isMxcUrl } from "./mxc-uri";
import { parseCachedEmojiUrl } from "./cached-emoji-url";
import {
  mediaBufferResponse,
  mediaResponse,
  protocolContentType,
  sniffEmoticonRasterContentType,
  sniffMediaContentType,
} from "./media-protocol-utils";
import { isAnimatedImage } from "./animated-image-metadata";
import { isTrustedProtocolRequest, type AppDocumentPolicy } from "./security";

export const MEDIA_PLAYBACK_SCHEME = "tungstn-media-playback";
export const MAX_EMOTICON_PLAYBACK_BYTES = MAX_EMOTICON_BYTES;
export const MAX_MEDIA_RANGE_CHUNK_BYTES = 2 * 1024 * 1024;
export const MAX_CONCURRENT_EMOTICON_INFLIGHT = 16;
export const MAX_CONCURRENT_RANGE_INFLIGHT = 8;
export const MAX_CONCURRENT_RANGE_PER_CLIENT = 4;
export const MAX_QUEUED_RANGE_WAITERS = 32;

const MAX_ANIMATION_STATUS_ENTRIES = 4_096;
const MAX_SNIFFED_MIME_ENTRIES = 4_096;
const MAX_NEGATIVE_CACHE_ENTRIES = 1_024;
const NEGATIVE_CACHE_TTL_MS = 60_000;

export type MediaPlaybackPurpose = "default" | "emoticon";
type MediaPlaybackSidecarCommand =
  | "fetch_media"
  | "fetch_media_range"
  | "fetch_emoticon_media"
  | "read_cached_emoji";
type AnimationStatus = "static" | "animated";

interface FetchMediaRangeArgs {
  clientId: string;
  url: string;
  start: number;
  maxBytes?: number;
  ifRange?: string | null;
  headOnly?: boolean;
}

interface FetchMediaRangeResult {
  status: number;
  data: string;
  mimeType: string;
  start: number;
  end: number | null;
  totalSize: number | null;
  etag: string | null;
  lastModified: string | null;
  rangeUnsupported: boolean;
}

type ParsedRangeRequest =
  | { kind: "range"; start: number; maxBytes: number }
  | { kind: "suffix"; suffixLength: number }
  | { kind: "invalid" };

interface NegativeCacheEntry {
  expiresAt: number;
  status: 415 | 502;
}

type PlaybackFetchOutcome =
  | { kind: "not-animated" }
  | { kind: "unsupported-media-type" }
  | { kind: "bytes"; bytes: Buffer; mimeType: string };

interface MediaPlaybackRequest {
  animatedOnly: boolean;
  clientId: string;
  expectedMimeType: string | null;
  purpose: MediaPlaybackPurpose;
  source: string;
}

interface MediaPlaybackProtocolServiceOptions {
  maxConcurrentEmoticonInFlight?: number;
  maxConcurrentRangeInFlight?: number;
  maxConcurrentRangePerClient?: number;
  maxQueuedRangeWaiters?: number;
  now?: () => number;
  policy?: AppDocumentPolicy;
  sidecarInvoke: (
    command: MediaPlaybackSidecarCommand,
    args: unknown,
  ) => Promise<unknown>;
}

class RangeQueueFullError extends Error {
  constructor() {
    super("Range fetch queue full");
    this.name = "RangeQueueFullError";
  }
}

class RangeRequestAbortedError extends Error {
  constructor() {
    super("Range request aborted");
    this.name = "RangeRequestAbortedError";
  }
}

interface RangeSlotWaiter {
  clientId: string;
  cleanup: () => void;
  reject: (error: Error) => void;
  resolve: () => void;
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new RangeRequestAbortedError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new RangeRequestAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function parseMediaPlaybackRequest(rawUrl: string): MediaPlaybackRequest | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.hostname !== "media") return null;
  const source = parsed.searchParams.get("source");
  const clientId = parsed.searchParams.get("clientId");
  if (!clientId || !isMxcUrl(source)) return null;

  const rawPurpose = parsed.searchParams.get("purpose");
  const purpose: MediaPlaybackPurpose = rawPurpose === "emoticon" ? "emoticon" : "default";

  return {
    animatedOnly: parsed.searchParams.get("animatedOnly") === "true",
    clientId,
    expectedMimeType: parsed.searchParams.get("mimeType") || null,
    purpose,
    source,
  };
}

function negativeCacheTtlMs(error: unknown): number {
  if (typeof error === "object" && error !== null && "retryAfterMs" in error) {
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (
      typeof retryAfterMs === "number"
      && Number.isFinite(retryAfterMs)
      && retryAfterMs > 0
    ) {
      return Math.max(NEGATIVE_CACHE_TTL_MS, retryAfterMs);
    }
  }
  return NEGATIVE_CACHE_TTL_MS;
}

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  while (map.size >= maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
  map.set(key, value);
}

function parseRangeRequestHeader(rangeHeader: string): ParsedRangeRequest {
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return { kind: "invalid" };

  const [, rawStart = "", rawEnd = ""] = match;
  if (!rawStart && !rawEnd) return { kind: "invalid" };

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: "invalid" };
    }
    return { kind: "suffix", suffixLength };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0) {
    return { kind: "invalid" };
  }

  if (!rawEnd) {
    return { kind: "range", start, maxBytes: MAX_MEDIA_RANGE_CHUNK_BYTES };
  }

  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start) {
    return { kind: "invalid" };
  }

  const spanMinusOne = end - start;
  const maxBytes =
    spanMinusOne >= MAX_MEDIA_RANGE_CHUNK_BYTES
      ? MAX_MEDIA_RANGE_CHUNK_BYTES
      : spanMinusOne + 1;
  return { kind: "range", start, maxBytes };
}

function isSafeHeaderValue(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && /^[\t\x20-\x7e]+$/.test(value)
  );
}

function rangeBufferBody(bytes: Buffer): BodyInit {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

function formatTotalSize(totalSize: unknown): string {
  return typeof totalSize === "number" && Number.isSafeInteger(totalSize) && totalSize >= 0
    ? String(totalSize)
    : "*";
}

function resolveRangeDeclaredMimeType(
  expectedMimeType: string | null,
  upstreamMimeType: string | undefined,
): string | undefined {
  const normalizedUpstream = upstreamMimeType?.split(";")[0]?.trim().toLowerCase();
  if (normalizedUpstream && normalizedUpstream !== "application/octet-stream") {
    return upstreamMimeType;
  }
  return expectedMimeType || upstreamMimeType;
}

export class MediaPlaybackProtocolService {
  private readonly maxConcurrentEmoticonInFlight: number;
  private readonly maxConcurrentRangeInFlight: number;
  private readonly maxConcurrentRangePerClient: number;
  private readonly maxQueuedRangeWaiters: number;
  private readonly now: () => number;
  private readonly policy: AppDocumentPolicy;
  private readonly sidecarInvoke: (
    command: MediaPlaybackSidecarCommand,
    args: unknown,
  ) => Promise<unknown>;
  private readonly animationStatusCache = new Map<string, AnimationStatus>();
  private readonly sniffedMimeCache = new Map<string, string>();
  private readonly negativeCache = new Map<string, NegativeCacheEntry>();
  private readonly inFlight = new Map<
    string,
    { token: symbol; promise: Promise<PlaybackFetchOutcome> }
  >();
  private readonly inFlightRange = new Map<
    string,
    { token: symbol; promise: Promise<FetchMediaRangeResult> }
  >();
  private readonly clientGenerations = new Map<string, number>();
  private readonly activeRangeByClient = new Map<string, number>();
  private readonly rangeWaiters: RangeSlotWaiter[] = [];
  private activeEmoticonFetches = 0;
  private activeRangeFetches = 0;

  constructor(options: MediaPlaybackProtocolServiceOptions) {
    this.maxConcurrentEmoticonInFlight =
      options.maxConcurrentEmoticonInFlight ?? MAX_CONCURRENT_EMOTICON_INFLIGHT;
    this.maxConcurrentRangeInFlight =
      options.maxConcurrentRangeInFlight ?? MAX_CONCURRENT_RANGE_INFLIGHT;
    this.maxConcurrentRangePerClient =
      options.maxConcurrentRangePerClient ?? MAX_CONCURRENT_RANGE_PER_CLIENT;
    this.maxQueuedRangeWaiters =
      options.maxQueuedRangeWaiters ?? MAX_QUEUED_RANGE_WAITERS;
    this.now = options.now ?? Date.now;
    this.policy = options.policy ?? { isDev: false };
    this.sidecarInvoke = options.sidecarInvoke;
  }

  private clientGeneration(clientId: string): number {
    return this.clientGenerations.get(clientId) ?? 0;
  }

  private sourceKey(clientId: string, source: string, purpose: MediaPlaybackPurpose): string {
    return `${clientId}\0${purpose}\0${source}`;
  }

  private inFlightKey(
    clientId: string,
    source: string,
    purpose: MediaPlaybackPurpose,
    animatedOnly: boolean,
  ): string {
    return `${clientId}\0${purpose}\0${source}\0${animatedOnly ? "1" : "0"}`;
  }

  private rangeFlightKey(
    clientId: string,
    source: string,
    start: number,
    maxBytes: number,
    headOnly: boolean,
    ifRange: string | undefined,
  ): string {
    const ifRangePart = ifRange === undefined ? "0" : `1:${ifRange}`;
    return `${clientId}\0${source}\0${start}\0${maxBytes}\0${headOnly ? "1" : "0"}\0${ifRangePart}`;
  }

  private mimeCacheKey(clientId: string, source: string): string {
    return `${clientId}\0${source}`;
  }

  private readSniffedMime(key: string): string | undefined {
    const mime = this.sniffedMimeCache.get(key);
    if (mime === undefined) return undefined;
    this.sniffedMimeCache.delete(key);
    this.sniffedMimeCache.set(key, mime);
    return mime;
  }

  invalidateForClient(clientId: string): void {
    const prefix = `${clientId}\0`;
    this.clientGenerations.set(clientId, this.clientGeneration(clientId) + 1);
    for (const key of [...this.animationStatusCache.keys()]) {
      if (key.startsWith(prefix)) this.animationStatusCache.delete(key);
    }
    for (const key of [...this.sniffedMimeCache.keys()]) {
      if (key.startsWith(prefix)) this.sniffedMimeCache.delete(key);
    }
    for (const key of [...this.negativeCache.keys()]) {
      if (key.startsWith(prefix)) this.negativeCache.delete(key);
    }
    for (const key of [...this.inFlight.keys()]) {
      if (key.startsWith(prefix)) this.inFlight.delete(key);
    }
    for (const key of [...this.inFlightRange.keys()]) {
      if (key.startsWith(prefix)) this.inFlightRange.delete(key);
    }
    for (let index = this.rangeWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.rangeWaiters[index]!;
      if (waiter.clientId === clientId) {
        this.rangeWaiters.splice(index, 1);
        waiter.cleanup();
        waiter.reject(new RangeRequestAbortedError());
      }
    }
  }

  private readAnimationStatus(key: string): AnimationStatus | undefined {
    const status = this.animationStatusCache.get(key);
    if (status === undefined) return undefined;
    this.animationStatusCache.delete(key);
    this.animationStatusCache.set(key, status);
    return status;
  }

  private readNegativeCache(key: string): NegativeCacheEntry | null {
    const entry = this.negativeCache.get(key);
    if (entry === undefined) return null;
    if (this.now() >= entry.expiresAt) {
      this.negativeCache.delete(key);
      return null;
    }
    this.negativeCache.delete(key);
    this.negativeCache.set(key, entry);
    return entry;
  }

  registerMxcProtocol(): void {
    protocol.handle("mxc", (request) => {
      if (!isTrustedProtocolRequest(request, this.policy, { sameOriginOnly: false })) {
        return mediaResponse("Forbidden", { status: 403 });
      }
      return mediaResponse("Account scope required", { status: 400 });
    });
  }

  registerPlaybackProtocol(): void {
    protocol.handle(MEDIA_PLAYBACK_SCHEME, (request) =>
      this.handlePlaybackRequest(request),
    );
  }

  private fetchPlaybackOutcome(
    playbackRequest: MediaPlaybackRequest,
    sourceKey: string,
    flightKey: string,
    knownAnimationStatus: AnimationStatus | undefined,
  ): Promise<PlaybackFetchOutcome> {
    const existing = this.inFlight.get(flightKey);
    if (existing) return existing.promise;

    const isEmoticon = playbackRequest.purpose === "emoticon";
    if (isEmoticon) this.activeEmoticonFetches += 1;

    const startGeneration = this.clientGeneration(playbackRequest.clientId);
    const token = Symbol("media-playback-in-flight");
    const promise = (async (): Promise<PlaybackFetchOutcome> => {
      try {
        const command: MediaPlaybackSidecarCommand =
          isEmoticon
            ? "fetch_emoticon_media"
            : "fetch_media";
        const result = (await this.sidecarInvoke(command, {
          clientId: playbackRequest.clientId,
          url: playbackRequest.source,
        })) as { data: string; mimeType: string };

        let bytes: Buffer;
        let resolvedMimeType = result.mimeType;
        if (isEmoticon) {
          bytes = decodeBoundedBase64(
            result.data,
            MAX_EMOTICON_BYTES,
            "Emoticon exceeds byte limit",
          );
          const sniffedMime = sniffEmoticonRasterContentType(bytes);
          if (!sniffedMime) {
            if (this.clientGeneration(playbackRequest.clientId) === startGeneration) {
              setBoundedLru(
                this.negativeCache,
                sourceKey,
                { expiresAt: this.now() + NEGATIVE_CACHE_TTL_MS, status: 415 },
                MAX_NEGATIVE_CACHE_ENTRIES,
              );
            }
            return { kind: "unsupported-media-type" };
          }
          resolvedMimeType = sniffedMime;
        } else {
          bytes = playbackRequest.animatedOnly
            ? decodeRemoteImageBase64(result.data)
            : Buffer.from(result.data, "base64");
        }

        if (playbackRequest.animatedOnly) {
          const animated =
            knownAnimationStatus === "animated"
              ? true
              : await isAnimatedImage(bytes);
          if (this.clientGeneration(playbackRequest.clientId) === startGeneration) {
            setBoundedLru(
              this.animationStatusCache,
              sourceKey,
              animated ? "animated" : "static",
              MAX_ANIMATION_STATUS_ENTRIES,
            );
          }
          if (!animated) {
            return { kind: "not-animated" };
          }
        }
        return { kind: "bytes", bytes, mimeType: resolvedMimeType };
      } catch (error) {
        if (this.clientGeneration(playbackRequest.clientId) === startGeneration) {
          setBoundedLru(
            this.negativeCache,
            sourceKey,
            { expiresAt: this.now() + negativeCacheTtlMs(error), status: 502 },
            MAX_NEGATIVE_CACHE_ENTRIES,
          );
        }
        if (this.policy.isDev) {
          console.warn(
            "[media-playback] fetch failed:",
            playbackRequest.source,
            error,
          );
        } else {
          console.warn("[media-playback] fetch failed");
        }
        throw error;
      } finally {
        if (isEmoticon) this.activeEmoticonFetches -= 1;
        if (this.inFlight.get(flightKey)?.token === token) {
          this.inFlight.delete(flightKey);
        }
      }
    })();

    this.inFlight.set(flightKey, { token, promise });
    return promise;
  }

  private tryAcquireRangeSlot(clientId: string): boolean {
    const clientActive = this.activeRangeByClient.get(clientId) ?? 0;
    if (
      this.activeRangeFetches >= this.maxConcurrentRangeInFlight
      || clientActive >= this.maxConcurrentRangePerClient
    ) {
      return false;
    }
    this.activeRangeFetches += 1;
    this.activeRangeByClient.set(clientId, clientActive + 1);
    return true;
  }

  private enqueueRangeWaiter(
    clientId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new RangeRequestAbortedError());
    }
    if (this.rangeWaiters.length >= this.maxQueuedRangeWaiters) {
      return Promise.reject(new RangeQueueFullError());
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: RangeSlotWaiter = {
        cleanup: () => {},
        clientId,
        reject,
        resolve,
      };
      if (signal) {
        const onAbort = () => {
          const idx = this.rangeWaiters.indexOf(waiter);
          if (idx >= 0) {
            this.rangeWaiters.splice(idx, 1);
          }
          reject(new RangeRequestAbortedError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanup = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }
      this.rangeWaiters.push(waiter);
    });
  }

  private dispatchNextRangeWaiter(): void {
    while (this.activeRangeFetches < this.maxConcurrentRangeInFlight) {
      const nextIndex = this.rangeWaiters.findIndex(
        (waiter) =>
          (this.activeRangeByClient.get(waiter.clientId) ?? 0)
          < this.maxConcurrentRangePerClient,
      );
      if (nextIndex < 0) return;
      const waiter = this.rangeWaiters.splice(nextIndex, 1)[0]!;
      waiter.cleanup();
      const clientActive = this.activeRangeByClient.get(waiter.clientId) ?? 0;
      this.activeRangeFetches += 1;
      this.activeRangeByClient.set(waiter.clientId, clientActive + 1);
      waiter.resolve();
    }
  }

  private releaseRangeSlot(clientId: string): void {
    this.activeRangeFetches = Math.max(0, this.activeRangeFetches - 1);
    const remaining = (this.activeRangeByClient.get(clientId) ?? 1) - 1;
    if (remaining <= 0) {
      this.activeRangeByClient.delete(clientId);
    } else {
      this.activeRangeByClient.set(clientId, remaining);
    }
    this.dispatchNextRangeWaiter();
  }

  private startMediaRangeFetch(
    flightKey: string,
    clientId: string,
    source: string,
    start: number,
    maxBytes: number,
    headOnly: boolean,
    ifRange: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<FetchMediaRangeResult> {
    const token = Symbol("media-playback-range-in-flight");
    const args: FetchMediaRangeArgs = {
      clientId,
      headOnly,
      maxBytes,
      start,
      url: source,
      ...(ifRange !== undefined ? { ifRange } : {}),
    };
    const promise = (async (): Promise<FetchMediaRangeResult> => {
      try {
        const raw = await this.sidecarInvoke("fetch_media_range", args);
        if (!raw || typeof raw !== "object") {
          throw new Error("Invalid media range response");
        }
        return raw as FetchMediaRangeResult;
      } catch (error) {
        if (this.policy.isDev) {
          console.warn("[media-playback] fetch failed:", source, error);
        } else {
          console.warn("[media-playback] fetch failed");
        }
        throw error;
      } finally {
        if (this.inFlightRange.get(flightKey)?.token === token) {
          this.inFlightRange.delete(flightKey);
        }
        this.releaseRangeSlot(clientId);
      }
    })();

    this.inFlightRange.set(flightKey, { token, promise });
    return awaitWithAbort(promise, signal);
  }

  private async waitAndInvokeMediaRange(
    flightKey: string,
    clientId: string,
    source: string,
    start: number,
    maxBytes: number,
    headOnly: boolean,
    ifRange: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<FetchMediaRangeResult> {
    await this.enqueueRangeWaiter(clientId, signal);
    if (signal?.aborted) {
      this.releaseRangeSlot(clientId);
      throw new RangeRequestAbortedError();
    }
    const coalesced = this.inFlightRange.get(flightKey);
    if (coalesced) {
      this.releaseRangeSlot(clientId);
      return awaitWithAbort(coalesced.promise, signal);
    }
    return this.startMediaRangeFetch(
      flightKey,
      clientId,
      source,
      start,
      maxBytes,
      headOnly,
      ifRange,
      signal,
    );
  }

  private invokeMediaRange(
    clientId: string,
    source: string,
    start: number,
    maxBytes: number,
    headOnly: boolean,
    ifRange: string | undefined,
    signal?: AbortSignal,
  ): Promise<FetchMediaRangeResult> {
    if (signal?.aborted) {
      return Promise.reject(new RangeRequestAbortedError());
    }
    const flightKey = this.rangeFlightKey(
      clientId,
      source,
      start,
      maxBytes,
      headOnly,
      ifRange,
    );
    const existing = this.inFlightRange.get(flightKey);
    if (existing) return awaitWithAbort(existing.promise, signal);

    if (this.tryAcquireRangeSlot(clientId)) {
      return this.startMediaRangeFetch(
        flightKey,
        clientId,
        source,
        start,
        maxBytes,
        headOnly,
        ifRange,
        signal,
      );
    }

    return this.waitAndInvokeMediaRange(
      flightKey,
      clientId,
      source,
      start,
      maxBytes,
      headOnly,
      ifRange,
      signal,
    );
  }

  private mapRangeInvokeError(error: unknown): Response {
    if (error instanceof RangeRequestAbortedError) {
      return mediaResponse("Client Closed Request", { status: 499 });
    }
    if (error instanceof RangeQueueFullError) {
      return mediaResponse("Service Unavailable", {
        status: 503,
        headers: { "Retry-After": "1" },
      });
    }
    return mediaResponse("Media playback fetch failed", { status: 502 });
  }

  private async handleRangePlaybackRequest(
    request: Request,
    playbackRequest: MediaPlaybackRequest,
    method: "GET" | "HEAD",
  ): Promise<Response> {
    const signal = request.signal;
    if (signal?.aborted) {
      return mediaResponse("Client Closed Request", { status: 499 });
    }
    const rangeHeader = request.headers.get("range");
    const ifRange = request.headers.get("if-range") ?? undefined;
    const isHead = method === "HEAD";
    const mimeKey = this.mimeCacheKey(playbackRequest.clientId, playbackRequest.source);
    const startGeneration = this.clientGeneration(playbackRequest.clientId);

    let start = 0;
    let maxBytes = MAX_MEDIA_RANGE_CHUNK_BYTES;
    let resolvedSuffixHead: {
      res: FetchMediaRangeResult;
      start: number;
      end: number;
      totalSize: number;
    } | null = null;

    if (rangeHeader !== null) {
      const parsed = parseRangeRequestHeader(rangeHeader);
      if (parsed.kind === "invalid") {
        return mediaResponse("Range not satisfiable", {
          status: 416,
          headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": "bytes */*",
          },
        });
      }

      if (parsed.kind === "suffix") {
        let headRes: FetchMediaRangeResult;
        try {
          headRes = await this.invokeMediaRange(
            playbackRequest.clientId,
            playbackRequest.source,
            0,
            1,
            true,
            undefined,
            signal,
          );
        } catch (error) {
          return this.mapRangeInvokeError(error);
        }

        if (headRes.rangeUnsupported === true) {
          return mediaResponse("Range streaming unsupported for large media", {
            status: 501,
            headers: { "Accept-Ranges": "none" },
          });
        }

        if (
          headRes.status === 416
          || typeof headRes.totalSize !== "number"
          || !Number.isSafeInteger(headRes.totalSize)
          || headRes.totalSize <= 0
        ) {
          return mediaResponse("Range not satisfiable", {
            status: 416,
            headers: {
              "Accept-Ranges": "bytes",
              "Content-Range": `bytes */${formatTotalSize(headRes.totalSize)}`,
            },
          });
        }

        start = Math.max(headRes.totalSize - parsed.suffixLength, 0);
        maxBytes = Math.min(headRes.totalSize - start, MAX_MEDIA_RANGE_CHUNK_BYTES);
        if (isHead) {
          resolvedSuffixHead = {
            end: start + maxBytes - 1,
            res: headRes,
            start,
            totalSize: headRes.totalSize,
          };
        }
      } else {
        start = parsed.start;
        maxBytes = parsed.maxBytes;
      }
    }

    if (resolvedSuffixHead) {
      const { res, start: rangeStart, end: rangeEnd, totalSize } = resolvedSuffixHead;
      const contentType =
        this.readSniffedMime(mimeKey)
        ?? protocolContentType(
          resolveRangeDeclaredMimeType(playbackRequest.expectedMimeType, res.mimeType),
        );
      const headers: Record<string, string> = {
        "Accept-Ranges": "bytes",
        "Content-Length": String(rangeEnd - rangeStart + 1),
        "Content-Range": `bytes ${rangeStart}-${rangeEnd}/${totalSize}`,
        "Content-Type": contentType,
      };
      if (isSafeHeaderValue(res.etag)) headers["ETag"] = res.etag;
      if (isSafeHeaderValue(res.lastModified)) headers["Last-Modified"] = res.lastModified;
      return mediaResponse(null, { status: 206, headers });
    }

    if (signal?.aborted) {
      return mediaResponse("Client Closed Request", { status: 499 });
    }

    let res: FetchMediaRangeResult;
    try {
      res = await this.invokeMediaRange(
        playbackRequest.clientId,
        playbackRequest.source,
        start,
        maxBytes,
        isHead,
        ifRange,
        signal,
      );
    } catch (error) {
      return this.mapRangeInvokeError(error);
    }

    if (res.rangeUnsupported === true) {
      return mediaResponse("Range streaming unsupported for large media", {
        status: 501,
        headers: { "Accept-Ranges": "none" },
      });
    }

    if (res.status === 416) {
      return mediaResponse("Range not satisfiable", {
        status: 416,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes */${formatTotalSize(res.totalSize)}`,
        },
      });
    }

    if (isHead) {
      if (res.status !== 200 && res.status !== 206) {
        return mediaResponse("Media playback fetch failed", { status: 502 });
      }
      const contentType =
        this.readSniffedMime(mimeKey)
        ?? protocolContentType(
          resolveRangeDeclaredMimeType(playbackRequest.expectedMimeType, res.mimeType),
        );
      const headers: Record<string, string> = {
        "Accept-Ranges": "bytes",
        "Content-Type": contentType,
      };
      if (isSafeHeaderValue(res.etag)) headers["ETag"] = res.etag;
      if (isSafeHeaderValue(res.lastModified)) headers["Last-Modified"] = res.lastModified;

      if (
        res.status === 206
        && typeof res.start === "number"
        && Number.isSafeInteger(res.start)
        && res.start >= 0
        && typeof res.end === "number"
        && Number.isSafeInteger(res.end)
        && res.end >= res.start
      ) {
        headers["Content-Range"] = `bytes ${res.start}-${res.end}/${formatTotalSize(res.totalSize)}`;
        headers["Content-Length"] = String(res.end - res.start + 1);
        return mediaResponse(null, { status: 206, headers });
      }

      if (
        typeof res.totalSize === "number"
        && Number.isSafeInteger(res.totalSize)
        && res.totalSize >= 0
      ) {
        headers["Content-Length"] = String(res.totalSize);
      }
      return mediaResponse(null, { status: 200, headers });
    }

    if (res.status !== 206 && res.status !== 200) {
      return mediaResponse("Media playback fetch failed", { status: 502 });
    }

    let bytes: Buffer;
    try {
      bytes = decodeBoundedBase64(
        res.data,
        MAX_MEDIA_RANGE_CHUNK_BYTES,
        "Media range chunk exceeds byte limit",
      );
    } catch {
      return mediaResponse("Media playback fetch failed", { status: 502 });
    }

    let contentType: string;
    if (start === 0 || res.status === 200 || res.start === 0) {
      contentType = sniffMediaContentType(
        bytes,
        resolveRangeDeclaredMimeType(playbackRequest.expectedMimeType, res.mimeType),
      );
      if (this.clientGeneration(playbackRequest.clientId) === startGeneration) {
        setBoundedLru(
          this.sniffedMimeCache,
          mimeKey,
          contentType,
          MAX_SNIFFED_MIME_ENTRIES,
        );
      }
    } else {
      contentType =
        this.readSniffedMime(mimeKey)
        ?? protocolContentType(
          resolveRangeDeclaredMimeType(playbackRequest.expectedMimeType, res.mimeType),
        );
    }

    const headers: Record<string, string> = {
      "Accept-Ranges": "bytes",
      "Content-Length": String(bytes.byteLength),
      "Content-Type": contentType,
    };
    if (isSafeHeaderValue(res.etag)) headers["ETag"] = res.etag;
    if (isSafeHeaderValue(res.lastModified)) headers["Last-Modified"] = res.lastModified;

    if (res.status === 206) {
      const responseStart = res.start;
      let responseEnd = -1;
      if (res.end !== null && res.end !== undefined) {
        responseEnd = res.end;
      } else if (bytes.byteLength > 0) {
        responseEnd = responseStart + bytes.byteLength - 1;
      }
      if (
        bytes.byteLength <= 0
        || typeof responseStart !== "number"
        || !Number.isSafeInteger(responseStart)
        || responseStart < 0
        || typeof responseEnd !== "number"
        || !Number.isSafeInteger(responseEnd)
        || responseEnd < responseStart
        || responseEnd - responseStart + 1 !== bytes.byteLength
      ) {
        return mediaResponse("Media playback fetch failed", { status: 502 });
      }
      headers["Content-Range"] =
        `bytes ${responseStart}-${responseEnd}/${formatTotalSize(res.totalSize)}`;
      return mediaResponse(rangeBufferBody(bytes), { status: 206, headers });
    }

    return mediaResponse(rangeBufferBody(bytes), { status: 200, headers });
  }

  async handlePlaybackRequest(request: Request): Promise<Response> {
    if (!isTrustedProtocolRequest(request, this.policy, { sameOriginOnly: false })) {
      return mediaResponse("Forbidden", { status: 403 });
    }
    const emoji = parseCachedEmojiUrl(request.url);
    if (emoji) {
      let result: { data: string } | null;
      try {
        result = await this.sidecarInvoke("read_cached_emoji", emoji) as { data: string } | null;
      } catch {
        // The account or room may have been retired before the image loaded.
        return mediaResponse(null, { status: 404 });
      }
      if (!result) {
        return mediaResponse(null, { status: 404 });
      }
      let bytes: Buffer;
      try {
        bytes = decodeBoundedBase64(
          result.data,
          MAX_EMOTICON_BYTES,
          "Cached emoji exceeds byte limit",
        );
      } catch {
        return mediaResponse("Unsupported Media Type", { status: 415 });
      }
      const mimeType = sniffEmoticonRasterContentType(bytes);
      if (!mimeType) {
        return mediaResponse("Unsupported Media Type", { status: 415 });
      }
      return mediaBufferResponse(bytes, request, mimeType, "no-store");
    }
    const playbackRequest = parseMediaPlaybackRequest(request.url);
    if (!playbackRequest) {
      return mediaResponse("Invalid media playback request", { status: 400 });
    }

    if (playbackRequest.purpose === "default" && !playbackRequest.animatedOnly) {
      const method = request.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return mediaResponse("Method not allowed", {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        });
      }
      if (request.headers.get("range") !== null || method === "HEAD") {
        return this.handleRangePlaybackRequest(request, playbackRequest, method);
      }
    }

    const sourceKey = this.sourceKey(
      playbackRequest.clientId,
      playbackRequest.source,
      playbackRequest.purpose,
    );
    const animationStatus = playbackRequest.animatedOnly
      ? this.readAnimationStatus(sourceKey)
      : undefined;
    if (playbackRequest.animatedOnly && animationStatus === "static") {
      return mediaResponse(null, {
        status: 204,
        headers: {
          "Cache-Control": "no-store",
        },
      });
    }

    const cachedFailure = this.readNegativeCache(sourceKey);
    if (cachedFailure) {
      return cachedFailure.status === 415
        ? mediaResponse("Unsupported Media Type", { status: 415 })
        : mediaResponse("Media playback fetch failed", { status: 502 });
    }

    const flightKey = this.inFlightKey(
      playbackRequest.clientId,
      playbackRequest.source,
      playbackRequest.purpose,
      playbackRequest.animatedOnly,
    );

    if (
      playbackRequest.purpose === "emoticon"
      && !this.inFlight.has(flightKey)
      && this.activeEmoticonFetches >= this.maxConcurrentEmoticonInFlight
    ) {
      return mediaResponse("Too Many Requests", {
        status: 429,
        headers: {
          "Retry-After": "1",
        },
      });
    }

    try {
      const outcome = await this.fetchPlaybackOutcome(
        playbackRequest,
        sourceKey,
        flightKey,
        animationStatus,
      );
      if (outcome.kind === "not-animated") {
        return mediaResponse(null, {
          status: 204,
          headers: {
            "Cache-Control": "no-store",
          },
        });
      }
      if (outcome.kind === "unsupported-media-type") {
        return mediaResponse("Unsupported Media Type", { status: 415 });
      }
      const contentType = playbackRequest.purpose === "emoticon"
        ? outcome.mimeType
        : sniffMediaContentType(
            outcome.bytes,
            playbackRequest.expectedMimeType || outcome.mimeType,
          );
      return mediaBufferResponse(outcome.bytes, request, contentType, "no-store");
    } catch {
      return mediaResponse("Media playback fetch failed", { status: 502 });
    }
  }
}
