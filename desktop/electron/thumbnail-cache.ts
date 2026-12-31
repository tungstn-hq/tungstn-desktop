import { mediaResponse } from "./media-protocol-utils";
import {
  ipcMain,
  protocol,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { isTrustedProtocolRequest, type AppDocumentPolicy } from "./security";
import { MEDIA_THUMBNAIL_CACHE_SCHEME } from "./thumbnail-cache-constants";
import { invalidateThumbnailCacheForClient } from "./thumbnail-cache-registry";
import {
  CachedThumbnailFailureError,
  UnsupportedThumbnailMediaTypeError,
  clearEncryptedThumbnailSourcesForClient,
  clearThumbnailFetchStateForClient,
  loadThumbnailBytes,
  parseThumbnailCacheRequest,
  registerEncryptedThumbnailSource,
  type SidecarInvoke,
} from "./thumbnail-cache-sources";

export { MEDIA_THUMBNAIL_CACHE_SCHEME } from "./thumbnail-cache-constants";

interface ThumbnailCacheServiceOptions {
  assertMayWrite?: (owner: string) => void;
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  policy?: AppDocumentPolicy;
  sidecarInvoke: SidecarInvoke;
}

export class ThumbnailCacheService {
  private readonly assertMayWrite?: (owner: string) => void;
  private readonly isTrustedIpcSender: (
    event: IpcMainEvent | IpcMainInvokeEvent,
  ) => boolean;
  private readonly policy: AppDocumentPolicy;
  private readonly sidecarInvoke: SidecarInvoke;

  constructor(options: ThumbnailCacheServiceOptions) {
    this.isTrustedIpcSender = options.isTrustedIpcSender;
    this.assertMayWrite = options.assertMayWrite;
    this.policy = options.policy ?? { isDev: false };
    this.sidecarInvoke = options.sidecarInvoke;
  }

  async invalidateForClient(clientId: string): Promise<void> {
    clearThumbnailFetchStateForClient(clientId);
    clearEncryptedThumbnailSourcesForClient(clientId);
    await invalidateThumbnailCacheForClient(clientId);
  }

  registerIpc(): void {
    registerAllowedIpcHandler(
      (allowedChannel, listener) => {
        ipcMain.handle(allowedChannel, listener);
      },
      "media-thumbnail-register-encrypted-source",
      async (event, raw: unknown) => {
        if (!this.isTrustedIpcSender(event)) {
          throw new Error("Blocked IPC call from untrusted sender");
        }
        if (typeof raw !== "object" || raw === null) {
          throw new Error("Invalid encrypted thumbnail source");
        }
        const clientId = (raw as { clientId?: unknown }).clientId;
        const sourceJson = (raw as { sourceJson?: unknown }).sourceJson;
        if (typeof clientId !== "string" || typeof sourceJson !== "string") {
          throw new Error("Invalid encrypted thumbnail source");
        }
        this.assertMayWrite?.(clientId);
        return registerEncryptedThumbnailSource(clientId, sourceJson);
      },
    );
  }

  registerProtocol(): void {
    protocol.handle(MEDIA_THUMBNAIL_CACHE_SCHEME, async (request) => {
      if (!isTrustedProtocolRequest(request, this.policy, { sameOriginOnly: false })) {
        return mediaResponse("Forbidden", { status: 403 });
      }
      const cacheRequest = parseThumbnailCacheRequest(request.url);
      if (!cacheRequest) {
        return mediaResponse("Invalid thumbnail cache request", { status: 400 });
      }

      try {
        this.assertMayWrite?.(cacheRequest.clientId);
        const thumbnail = await loadThumbnailBytes(
          cacheRequest,
          this.sidecarInvoke,
        );
        this.assertMayWrite?.(cacheRequest.clientId);
        const body = thumbnail.bytes.buffer.slice(
          thumbnail.bytes.byteOffset,
          thumbnail.bytes.byteOffset + thumbnail.bytes.byteLength,
        ) as ArrayBuffer;
        return mediaResponse(body, {
          status: 200,
          headers: {
            "Cache-Control": "no-store",
            "Content-Length": String(thumbnail.bytes.byteLength),
            "Content-Type": thumbnail.mimeType || "application/octet-stream",
          },
        });
      } catch (error) {
        if (
          error instanceof UnsupportedThumbnailMediaTypeError
          || (error instanceof CachedThumbnailFailureError && error.status === 415)
        ) {
          return mediaResponse("Unsupported Media Type", { status: 415 });
        }
        if (!(error instanceof CachedThumbnailFailureError)) {
          if (this.policy.isDev) {
            console.warn("[thumbnail-cache] fetch failed:", request.url, error);
          } else {
            console.warn("[thumbnail-cache] fetch failed");
          }
        }
        return mediaResponse("Thumbnail fetch failed", { status: 502 });
      }
    });
  }
}
