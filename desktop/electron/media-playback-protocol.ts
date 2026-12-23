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

type MediaPlaybackSidecarCommand = "fetch_media" | "read_cached_emoji";

interface MediaPlaybackRequest {
  animatedOnly: boolean;
  clientId: string;
  expectedMimeType: string | null;
  source: string;
}

interface MediaPlaybackProtocolServiceOptions {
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

export class MediaPlaybackProtocolService {
  private readonly policy: AppDocumentPolicy;
  private readonly sidecarInvoke: (
    command: MediaPlaybackSidecarCommand,
    args: unknown,
  ) => Promise<unknown>;

  constructor(options: MediaPlaybackProtocolServiceOptions) {
    this.policy = options.policy ?? { isDev: false };
    this.sidecarInvoke = options.sidecarInvoke;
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

    try {
      const result = (await this.sidecarInvoke("fetch_media", {
        clientId: playbackRequest.clientId,
        url: playbackRequest.source,
      })) as { data: string; mimeType: string };
      const bytes = playbackRequest.animatedOnly ? decodeRemoteImageBase64(result.data) : Buffer.from(result.data, "base64");
      if (
        playbackRequest.animatedOnly
        && !(await isAnimatedImage(bytes))
      ) {
        return mediaResponse(null, {
          status: 204,
          headers: {
            "Cache-Control": "no-store",
          },
        });
      }
      return mediaBufferResponse(
        bytes,
        request,
        sniffMediaContentType(
          bytes,
          playbackRequest.expectedMimeType || result.mimeType,
        ),
        "no-store",
      );
    } catch (error) {
      if (this.policy.isDev) {
        console.warn(
          "[media-playback] fetch failed:",
          playbackRequest.source,
          error,
        );
      } else {
        console.warn("[media-playback] fetch failed");
      }
      return mediaResponse("Media playback fetch failed", { status: 502 });
    }
  }
}
