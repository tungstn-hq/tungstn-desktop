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
  sniffEmoticonRasterContentType,
  sniffMediaContentType,
} from "./media-protocol-utils";
import { isAnimatedImage } from "./animated-image-metadata";
import { isTrustedProtocolRequest, type AppDocumentPolicy } from "./security";

export const MEDIA_PLAYBACK_SCHEME = "tungstn-media-playback";
export const MAX_EMOTICON_PLAYBACK_BYTES = MAX_EMOTICON_BYTES;
export const MAX_CONCURRENT_EMOTICON_INFLIGHT = 16;

const MAX_ANIMATION_STATUS_ENTRIES = 4_096;
const MAX_NEGATIVE_CACHE_ENTRIES = 1_024;
const NEGATIVE_CACHE_TTL_MS = 60_000;

export type MediaPlaybackPurpose = "default" | "emoticon";
type MediaPlaybackSidecarCommand = "fetch_media" | "fetch_emoticon_media" | "read_cached_emoji";
type AnimationStatus = "static" | "animated";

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
  now?: () => number;
  policy?: AppDocumentPolicy;
  sidecarInvoke: (
    command: MediaPlaybackSidecarCommand,
    args: unknown,
  ) => Promise<unknown>;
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

export class MediaPlaybackProtocolService {
  private readonly maxConcurrentEmoticonInFlight: number;
  private readonly now: () => number;
  private readonly policy: AppDocumentPolicy;
  private readonly sidecarInvoke: (
    command: MediaPlaybackSidecarCommand,
    args: unknown,
  ) => Promise<unknown>;
  private readonly animationStatusCache = new Map<string, AnimationStatus>();
  private readonly negativeCache = new Map<string, NegativeCacheEntry>();
  private readonly inFlight = new Map<
    string,
    { token: symbol; promise: Promise<PlaybackFetchOutcome> }
  >();
  private readonly clientGenerations = new Map<string, number>();
  private activeEmoticonFetches = 0;

  constructor(options: MediaPlaybackProtocolServiceOptions) {
    this.maxConcurrentEmoticonInFlight =
      options.maxConcurrentEmoticonInFlight ?? MAX_CONCURRENT_EMOTICON_INFLIGHT;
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

  invalidateForClient(clientId: string): void {
    const prefix = `${clientId}\0`;
    this.clientGenerations.set(clientId, this.clientGeneration(clientId) + 1);
    for (const key of [...this.animationStatusCache.keys()]) {
      if (key.startsWith(prefix)) this.animationStatusCache.delete(key);
    }
    for (const key of [...this.negativeCache.keys()]) {
      if (key.startsWith(prefix)) this.negativeCache.delete(key);
    }
    for (const key of [...this.inFlight.keys()]) {
      if (key.startsWith(prefix)) this.inFlight.delete(key);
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
