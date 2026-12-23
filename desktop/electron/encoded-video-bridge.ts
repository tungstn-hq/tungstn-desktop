import { randomBytes, timingSafeEqual } from "crypto";
import { createServer, type Server, type Socket } from "net";
import type { AddressInfo } from "net";
import type { BrowserWindow } from "electron";

const AUTH_MAGIC = Buffer.from("TGVIPC01", "ascii");
const AUTH_BYTES = AUTH_MAGIC.length + 32;
const FRAME_VERSION = 1;
const FLAG_KEY_FRAME = 1;
const FLAG_TRACK_ENDED = 2;
const FLAG_LOCAL_PREVIEW = 4;
const FRAME_FIXED_BODY_BYTES = 20;
const FRAME_PREFIX_BYTES = 4;
const MAX_FRAME_BODY_BYTES = 32 * 1024 * 1024 + 4 * 1024;
const MAX_PENDING_BYTES = MAX_FRAME_BODY_BYTES * 2;
const MAX_MIME_TYPE_BYTES = 256;
const MAX_TRACK_ID_BYTES = 1024;
const MAX_CONNECTIONS = 16;
const FRAME_CHANNEL = "native-encoded-video-frame";

interface EncodedVideoBridgeOptions {
  getMainWindow: () => BrowserWindow | null;
  isRendererReady: () => boolean;
}

interface EncodedVideoFrameMessage {
  data: Buffer;
  ended: boolean;
  keyFrame: boolean;
  localPreview: boolean;
  kind: "tungstn-encoded-video-frame";
  mimeType: string;
  rtpTimestamp: number;
  ssrc: number;
  trackId: string;
}

export class EncodedVideoBridgeService {
  private readonly nonce = randomBytes(32);
  private readonly sockets = new Set<Socket>();
  private address: string | null = null;
  private server: Server | null = null;
  private reportedFirstFrame = false;

  constructor(private readonly options: EncodedVideoBridgeOptions) {}

  async start(): Promise<void> {
    if (this.server) return;
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener("listening", onListening);
        this.server = null;
        reject(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        const address = server.address() as AddressInfo | null;
        if (!address) {
          this.server = null;
          server.close();
          reject(new Error("encoded-video bridge has no listening address"));
          return;
        }
        this.address = `${address.address}:${address.port}`;
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true });
    });
    console.info("[encoded-video] Authenticated bridge started");
  }

  sidecarEnvironment(): NodeJS.ProcessEnv {
    if (!this.address || !this.server) return {};
    return {
      TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS: this.address,
    };
  }

  sidecarNonce(): Buffer {
    return Buffer.from(this.nonce);
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = null;
    this.address = null;
  }

  private accept(socket: Socket): void {
    if (this.sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.setNoDelay(true);

    // Bound the entire handshake even if the client sends it a byte at a time.
    const authDeadline = setTimeout(() => socket.destroy(), 5_000);
    authDeadline.unref();
    let authenticated = false;
    let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      if (pending.length + chunk.length > MAX_PENDING_BYTES) {
        socket.destroy();
        return;
      }
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

      if (!authenticated) {
        if (pending.length < AUTH_BYTES) return;
        const magic = pending.subarray(0, AUTH_MAGIC.length);
        const nonce = pending.subarray(AUTH_MAGIC.length, AUTH_BYTES);
        if (!magic.equals(AUTH_MAGIC) || !timingSafeEqual(nonce, this.nonce)) {
          socket.destroy();
          return;
        }
        clearTimeout(authDeadline);
        authenticated = true;
        pending = pending.subarray(AUTH_BYTES);
      }

      try {
        pending = this.parseFrames(pending);
      } catch {
        socket.destroy();
      }
    });
    const discard = () => { clearTimeout(authDeadline); this.sockets.delete(socket); };
    socket.once("close", discard);
    socket.once("error", discard);
  }

  private parseFrames(source: Buffer<ArrayBufferLike>): Buffer<ArrayBufferLike> {
    let offset = 0;
    while (source.length - offset >= FRAME_PREFIX_BYTES) {
      const bodyLength = source.readUInt32LE(offset);
      if (
        bodyLength < FRAME_FIXED_BODY_BYTES
        || bodyLength > MAX_FRAME_BODY_BYTES
      ) {
        throw new Error("invalid encoded-video frame length");
      }
      const messageLength = FRAME_PREFIX_BYTES + bodyLength;
      if (source.length - offset < messageLength) break;

      const header = offset + FRAME_PREFIX_BYTES;
      const version = source[header];
      const flags = source[header + 1];
      const mimeLength = source.readUInt16LE(header + 2);
      const trackLength = source.readUInt16LE(header + 4);
      const reserved = source.readUInt16LE(header + 6);
      const rtpTimestamp = source.readUInt32LE(header + 8);
      const ssrc = source.readUInt32LE(header + 12);
      const dataLength = source.readUInt32LE(header + 16);
      if (
        version !== FRAME_VERSION
        || reserved !== 0
        || (flags & ~(FLAG_KEY_FRAME | FLAG_TRACK_ENDED | FLAG_LOCAL_PREVIEW)) !== 0
        || mimeLength > MAX_MIME_TYPE_BYTES
        || trackLength > MAX_TRACK_ID_BYTES
        || bodyLength
          !== FRAME_FIXED_BODY_BYTES + mimeLength + trackLength + dataLength
      ) {
        throw new Error("invalid encoded-video frame header");
      }

      let fieldOffset = header + FRAME_FIXED_BODY_BYTES;
      const mimeType = source.toString("utf8", fieldOffset, fieldOffset + mimeLength);
      fieldOffset += mimeLength;
      const trackId = source.toString("utf8", fieldOffset, fieldOffset + trackLength);
      fieldOffset += trackLength;
      const data = Buffer.from(source.subarray(fieldOffset, fieldOffset + dataLength));
      const ended = (flags & FLAG_TRACK_ENDED) !== 0;
      if (!trackId || (ended && (mimeLength !== 0 || dataLength !== 0))) {
        throw new Error("invalid encoded-video frame fields");
      }
      this.present({
        data,
        ended,
        keyFrame: (flags & FLAG_KEY_FRAME) !== 0,
        localPreview: (flags & FLAG_LOCAL_PREVIEW) !== 0,
        kind: "tungstn-encoded-video-frame",
        mimeType,
        rtpTimestamp,
        ssrc,
        trackId,
      });
      offset += messageLength;
    }
    return offset === 0 ? source : source.subarray(offset);
  }

  private present(frame: EncodedVideoFrameMessage): void {
    const window = this.options.getMainWindow();
    if (
      !this.options.isRendererReady()
      || !window
      || window.isDestroyed()
      || window.webContents.isDestroyed()
      || window.webContents.isCrashed()
      || window.webContents.isLoadingMainFrame()
    ) {
      return;
    }
    if (!this.reportedFirstFrame && !frame.ended) {
      this.reportedFirstFrame = true;
      console.info(
        `[encoded-video] Received first frame track=${frame.trackId} mime=${frame.mimeType} bytes=${frame.data.length}`,
      );
    }
    window.webContents.send(FRAME_CHANNEL, frame);
  }
}
