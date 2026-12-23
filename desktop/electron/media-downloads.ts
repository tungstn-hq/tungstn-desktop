import { mediaResponse } from "./media-protocol-utils";
import { downloadKeyClientId } from "./download-key";
import path from "node:path";
import {
  app,
  ipcMain,
  protocol,
  session,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import fs from "fs";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { MEDIA_DOWNLOAD_SCHEME } from "./media-download-constants";
import {
  getExistingMediaDownloadRecord,
  getMediaDownloadStatus,
  invalidateMediaDownloadRecord,
  isValidMediaDownloadKey,
  mediaDownloadContentType,
  openMediaDownload,
  readMediaDownload,
  clearAccountDownloads,
  downloadGeneration,
  pruneAbandonedDownloadWrites,
  rememberCompletedMediaDownload,
  type MediaDownloadIntent,
} from "./media-download-registry";
import { sanitizeDownloadFilename } from "./download-filename";
import {
  fileStreamBody,
  parseMediaRangeHeader,
} from "./media-protocol-utils";
import { isTrustedProtocolRequest, type AppDocumentPolicy } from "./security";

export { MEDIA_DOWNLOAD_SCHEME } from "./media-download-constants";

interface MediaDownloadServiceOptions {
  getMainWindow: () => BrowserWindow | null;
  assertMayWrite?: (owner: string) => void;
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  policy?: AppDocumentPolicy;
}

interface PendingDownload extends MediaDownloadIntent {
  blobUrl?: string;
}
const pendingMediaDownloadIntents = new Map<string, PendingDownload>();
let mediaDownloadTrackingInstalled = false;

function takePendingMediaDownloadIntent(blobUrl: string): MediaDownloadIntent | null {
  for (const [ticket, intent] of pendingMediaDownloadIntents) {
    if (intent.blobUrl === blobUrl) {
      pendingMediaDownloadIntents.delete(ticket);
      return intent;
    }
  }
  return null;
}

export class MediaDownloadService {
  activeDownloads = 0;
  private readonly getMainWindow: () => BrowserWindow | null;
  private readonly assertMayWrite?: (owner: string) => void;
  private readonly isTrustedIpcSender: (
    event: IpcMainEvent | IpcMainInvokeEvent,
  ) => boolean;
  private readonly policy: AppDocumentPolicy;

  constructor(options: MediaDownloadServiceOptions) {
    this.getMainWindow = options.getMainWindow;
    this.isTrustedIpcSender = options.isTrustedIpcSender;
    this.assertMayWrite = options.assertMayWrite;
    this.policy = options.policy ?? { isDev: false };
  }

  async removeLegacyRegistry(): Promise<void> {
    await pruneAbandonedDownloadWrites();
    await fs.promises.rm(path.join(app.getPath("userData"), "media-downloads.json"), { force: true });
  }

  forgetAccount(clientId: string): Promise<void> {
    for (const [ticket, intent] of pendingMediaDownloadIntents) {
      if (downloadKeyClientId(intent.mediaKey) === clientId) pendingMediaDownloadIntents.delete(ticket);
    }
    return clearAccountDownloads(clientId);
  }

  registerIpc(): void {
    const handle = (
      channel: string,
      listener: Parameters<typeof ipcMain.handle>[1],
    ) => {
      registerAllowedIpcHandler((allowedChannel, allowedListener) => {
        ipcMain.handle(allowedChannel, allowedListener);
      }, channel, listener);
    };
    const assertTrusted = (event: IpcMainEvent | IpcMainInvokeEvent) => {
      if (!this.isTrustedIpcSender(event)) {
        throw new Error("Blocked IPC call from untrusted sender");
      }
    };
    const assertMediaKey = (rawMediaKey: unknown): string => {
      if (!isValidMediaDownloadKey(rawMediaKey)) {
        throw new Error("Invalid media download key");
      }
      this.assertMayWrite?.(downloadKeyClientId(rawMediaKey)!);
      return rawMediaKey;
    };

    handle(
      "media-download-register-intent",
      async (event, rawIntent: unknown) => {
        assertTrusted(event);
        if (typeof rawIntent !== "object" || rawIntent === null) {
          throw new Error("Invalid media download intent");
        }
        const mediaKey = assertMediaKey(
          (rawIntent as { mediaKey?: unknown }).mediaKey,
        );
        const { filename, ticket, blobUrl } = rawIntent as Record<string, unknown>;
        if (typeof ticket !== "string" || !/^[a-f0-9-]{32,64}$/.test(ticket)) throw new Error("Invalid download ticket");
        const now = Date.now();
        for (const [id, intent] of pendingMediaDownloadIntents) {
          if (now - intent.registeredAt > 10 * 60_000) pendingMediaDownloadIntents.delete(id);
        }
        if (blobUrl !== undefined) {
          const original = pendingMediaDownloadIntents.get(ticket);
          if (!original || original.mediaKey !== mediaKey || original.blobUrl || typeof blobUrl !== "string"
              || !/^blob:null\/[a-f0-9-]{36}$/.test(blobUrl)) throw new Error("Invalid sandbox download");
          original.blobUrl = blobUrl;
        } else {
          if (pendingMediaDownloadIntents.has(ticket) || pendingMediaDownloadIntents.size >= 512) throw new Error("Download registration unavailable");
          pendingMediaDownloadIntents.set(ticket, {
            filename: sanitizeDownloadFilename(filename), mediaKey, registeredAt: now,
            generation: downloadGeneration(downloadKeyClientId(mediaKey)!),
          });
        }
      },
    );

    handle(
      "media-download-status",
      async (event, rawMediaKey: unknown) => {
        assertTrusted(event);
        return getMediaDownloadStatus(assertMediaKey(rawMediaKey));
      },
    );

    handle(
      "media-download-open",
      async (event, rawMediaKey: unknown) => {
        assertTrusted(event);
        return openMediaDownload(assertMediaKey(rawMediaKey), "open", this.getMainWindow());
      },
    );

    handle(
      "media-download-show",
      async (event, rawMediaKey: unknown) => {
        assertTrusted(event);
        return openMediaDownload(assertMediaKey(rawMediaKey), "show");
      },
    );

    handle(
      "media-download-read",
      async (event, rawMediaKey: unknown) => {
        assertTrusted(event);
        return readMediaDownload(assertMediaKey(rawMediaKey));
      },
    );
  }

  installTracking(): void {
    if (mediaDownloadTrackingInstalled) return;
    mediaDownloadTrackingInstalled = true;

    session.defaultSession.on("will-download", (_event, item) => {
      this.activeDownloads++;
      item.once("done", () => { this.activeDownloads--; });
      const intent = takePendingMediaDownloadIntent(item.getURL());
      if (!intent) return;

      item.once("done", (_doneEvent, state) => {
        void (async () => {
          let filename = intent.filename;
          let finishedState = state;
          try {
            if (state === "completed") {
              const record = await rememberCompletedMediaDownload(intent, item);
              if (!record) return;
              filename = record.filename;
            }
          } catch (error) {
            finishedState = "interrupted";
            if (this.policy.isDev) {
              console.warn(
                "[downloads] Failed to remember completed media download",
                error,
              );
            } else {
              console.warn("[downloads] Failed to remember completed media download");
            }
          }
          this.getMainWindow()?.webContents.send("media-download-finished", {
            filename,
            mediaKey: intent.mediaKey,
            state: finishedState,
          });
        })();
      });
    });
  }

  registerProtocol(): void {
    protocol.handle(MEDIA_DOWNLOAD_SCHEME, async (request) => {
      if (!isTrustedProtocolRequest(request, this.policy, { sameOriginOnly: false })) {
        return mediaResponse("Forbidden", { status: 403 });
      }
      try {
        const parsed = new URL(request.url);
        const mediaKey = decodeURIComponent(
          parsed.pathname.split("/").filter(Boolean)[0] ?? "",
        );
        if (!isValidMediaDownloadKey(mediaKey)) {
          return mediaResponse("Invalid media download key", { status: 400 });
        }

        this.assertMayWrite?.(downloadKeyClientId(mediaKey)!);
        const record = await getExistingMediaDownloadRecord(mediaKey);
        if (!record) {
          return mediaResponse("Media download not found", { status: 404 });
        }

        const stats = await fs.promises.stat(record.path);
        if (!stats.isFile()) {
          invalidateMediaDownloadRecord(mediaKey);
          return mediaResponse("Media download not found", { status: 404 });
        }

        const contentType = mediaDownloadContentType(record.filename);
        const totalSize = stats.size;
        const byteRange = parseMediaRangeHeader(
          request.headers.get("range"),
          totalSize,
        );
        if (byteRange === "invalid") {
          return mediaResponse("Range not satisfiable", {
            status: 416,
            headers: {
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
              "Content-Range": `bytes */${totalSize}`,
              "Content-Type": contentType,
            },
          });
        }

        const contentLength = byteRange
          ? byteRange.end - byteRange.start + 1
          : totalSize;
        const headers: Record<string, string> = {
          "Accept-Ranges": "bytes",
          "Cache-Control": "no-store",
          "Content-Length": String(contentLength),
          "Content-Type": contentType,
        };
        if (byteRange) {
          headers["Content-Range"] = `bytes ${byteRange.start}-${byteRange.end}/${totalSize}`;
        }

        return mediaResponse(
          fileStreamBody(record.path, byteRange ?? undefined),
          {
            status: byteRange ? 206 : 200,
            headers,
          },
        );
      } catch (error) {
        if (this.policy.isDev) {
          console.warn("[downloads] preview fetch failed:", request.url, error);
        } else {
          console.warn("[downloads] preview fetch failed");
        }
        return mediaResponse("Media download preview failed", { status: 500 });
      }
    });
  }
}
