import { decodeRemoteImageBase64 } from "./remote-image-contract";
import { protocol } from "electron";
import { isMxcUrl } from "./mxc-uri";
import { parseCachedEmojiUrl } from "./cached-emoji-url";
import {
  mediaBufferResponse,
  mediaResponse,
  sniffMediaContentType,
} from "./media-protocol-utils";
import { isAnimatedImage } from "./animated-image-metadata";
import { isTrustedProtocolRequest, type AppDocumentPolicy } from "./security";

export const MEDIA_PLAYBACK_SCHEME = "tungstn-media-playback";

const MAX_ANIMATION_STATUS_ENTRIES = 4_096;
const MAX_NEGATIVE_CACHE_ENTRIES = 1_024;
const NEGATIVE_CACHE_TTL_MS = 60_000;

type MediaPlaybackSidecarCommand = "fetch_media" | "read_cached_emoji";
type AnimationStatus = "static" | "animated";

type PlaybackFetchOutcome =
  | { kind: "not-animated" }
  | { kind: "bytes"; bytes: Buffer; mimeType: string };

interface MediaPlaybackRequest {
  animatedOnly: boolean;
  clientId: string;
  expectedMimeType: string | null;
  source: string;
}

interface MediaPlaybackProtocolServiceOptions {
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

  return {
    animatedOnly: parsed.searchParams.get("animatedOnly") === "true",
    clientId,
    expectedMimeType: parsed.searchParams.get("mimeType") || null,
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
  private readonly now: () => number;
  private readonly policy: AppDocumentPolicy;
  private readonly sidecarInvoke: (
    command: MediaPlaybackSidecarCommand,
    args: unknown,
  ) => Promise<unknown>;
  private readonly animationStatusCache = new Map<string, AnimationStatus>();
  private readonly negativeCache = new Map<string, number>();
  private readonly inFlight = new Map<
    string,
    { token: symbol; promise: Promise<PlaybackFetchOutcome> }
  >();
  private readonly clientGenerations = new Map<string, number>();

  constructor(options: MediaPlaybackProtocolServiceOptions) {
    this.now = options.now ?? Date.now;
    this.policy = options.policy ?? { isDev: false };
    this.sidecarInvoke = options.sidecarInvoke;
  }

  private clientGeneration(clientId: string): number {
    return this.clientGenerations.get(clientId) ?? 0;
  }

  private sourceKey(clientId: string, source: string): string {
    return `${clientId}\0${source}`;
  }

  private inFlightKey(clientId: string, source: string, animatedOnly: boolean): string {
    return `${clientId}\0${source}\0${animatedOnly ? "1" : "0"}`;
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

  private isNegativelyCached(key: string): boolean {
    const expiresAt = this.negativeCache.get(key);
    if (expiresAt === undefined) return false;
    if (this.now() >= expiresAt) {
      this.negativeCache.delete(key);
      return false;
    }
    this.negativeCache.delete(key);
    this.negativeCache.set(key, expiresAt);
    return true;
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

    const startGeneration = this.clientGeneration(playbackRequest.clientId);
    const token = Symbol("media-playback-in-flight");
    const promise = (async (): Promise<PlaybackFetchOutcome> => {
      try {
        const result = (await this.sidecarInvoke("fetch_media", {
          clientId: playbackRequest.clientId,
          url: playbackRequest.source,
        })) as { data: string; mimeType: string };
        const bytes = playbackRequest.animatedOnly
          ? decodeRemoteImageBase64(result.data)
          : Buffer.from(result.data, "base64");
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
        return { kind: "bytes", bytes, mimeType: result.mimeType };
      } catch (error) {
        if (this.clientGeneration(playbackRequest.clientId) === startGeneration) {
          setBoundedLru(
            this.negativeCache,
            sourceKey,
            this.now() + negativeCacheTtlMs(error),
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
      try {
        const result = await this.sidecarInvoke("read_cached_emoji", emoji) as { data: string } | null;
        if (result) {
          const bytes = Buffer.from(result.data, "base64");
          return mediaBufferResponse(bytes, request, sniffMediaContentType(bytes, null), "no-store");
        }
      } catch {
        // The account or room may have been retired before the image loaded.
      }
      return mediaResponse(null, { status: 404 });
    }
    const playbackRequest = parseMediaPlaybackRequest(request.url);
    if (!playbackRequest) {
      return mediaResponse("Invalid media playback request", { status: 400 });
    }

    const sourceKey = this.sourceKey(playbackRequest.clientId, playbackRequest.source);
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

    if (this.isNegativelyCached(sourceKey)) {
      return mediaResponse("Media playback fetch failed", { status: 502 });
    }

    const flightKey = this.inFlightKey(
      playbackRequest.clientId,
      playbackRequest.source,
      playbackRequest.animatedOnly,
    );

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
      return mediaBufferResponse(
        outcome.bytes,
        request,
        sniffMediaContentType(
          outcome.bytes,
          playbackRequest.expectedMimeType || outcome.mimeType,
        ),
        "no-store",
      );
    } catch {
      return mediaResponse("Media playback fetch failed", { status: 502 });
    }
  }
}
