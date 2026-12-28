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
  isWindowVisible?: () => boolean;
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
    const pending = new ChunkQueue();
    socket.on("data", (chunk) => {
      if (pending.length + chunk.length > MAX_PENDING_BYTES) {
        socket.destroy();
        return;
      }
      pending.push(chunk);

      if (!authenticated) {
        if (pending.length < AUTH_BYTES) return;
        const handshake = pending.consume(AUTH_BYTES);
        const magic = handshake.subarray(0, AUTH_MAGIC.length);
        const nonce = handshake.subarray(AUTH_MAGIC.length, AUTH_BYTES);
        if (!magic.equals(AUTH_MAGIC) || !timingSafeEqual(nonce, this.nonce)) {
          socket.destroy();
          return;
        }
        clearTimeout(authDeadline);
        authenticated = true;
      }

      try {
        this.parseFrames(pending);
      } catch {
        socket.destroy();
      }
    });
    const discard = () => { clearTimeout(authDeadline); this.sockets.delete(socket); };
    socket.once("close", discard);
    socket.once("error", discard);
  }

  private parseFrames(pending: ChunkQueue): void {
    while (pending.length >= FRAME_PREFIX_BYTES) {
      const bodyLength = pending.peekUInt32LE();
      if (
        bodyLength < FRAME_FIXED_BODY_BYTES
        || bodyLength > MAX_FRAME_BODY_BYTES
      ) {
        throw new Error("invalid encoded-video frame length");
      }
      const messageLength = FRAME_PREFIX_BYTES + bodyLength;
      if (pending.length < messageLength) break;

      const source = pending.consume(messageLength);
      const header = FRAME_PREFIX_BYTES;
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
    }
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
    if (
      frame.localPreview
      && !frame.ended
      && this.options.isWindowVisible
      && !this.options.isWindowVisible()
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

export class ChunkQueue {
  private chunks: (Buffer<ArrayBufferLike> | undefined)[] = [];
  private headIndex = 0;
  private headOffset = 0;
  private totalBytes = 0;

  get length(): number {
    return this.totalBytes;
  }

  push(chunk: Buffer<ArrayBufferLike>): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
  }

  peekUInt32LE(): number {
    if (this.totalBytes < 4) {
      throw new RangeError("ChunkQueue has fewer than 4 bytes available");
    }
    const first = this.chunks[this.headIndex]!;
    if (first.length - this.headOffset >= 4) {
      return first.readUInt32LE(this.headOffset);
    }
    let value = 0;
    let remaining = 4;
    let shift = 0;
    let idx = this.headIndex;
    let offset = this.headOffset;
    while (remaining > 0) {
      const chunk = this.chunks[idx]!;
      const available = chunk.length - offset;
      const take = Math.min(remaining, available);
      for (let i = 0; i < take; i += 1) {
        value |= chunk[offset + i]! << shift;
        shift += 8;
      }
      remaining -= take;
      idx += 1;
      offset = 0;
    }
    return value >>> 0;
  }

  consume(byteLength: number): Buffer<ArrayBufferLike> {
    if (
      !Number.isInteger(byteLength)
      || byteLength < 0
      || byteLength > this.totalBytes
    ) {
      throw new RangeError(
        `ChunkQueue.consume(${byteLength}) out of bounds for ${this.totalBytes} buffered bytes`,
      );
    }
    if (byteLength === 0) return Buffer.alloc(0);

    const first = this.chunks[this.headIndex]!;
    const firstAvailable = first.length - this.headOffset;
    if (firstAvailable >= byteLength) {
      const start = this.headOffset;
      const view = first.subarray(start, start + byteLength);
      this.headOffset += byteLength;
      this.totalBytes -= byteLength;
      if (this.headOffset === first.length) {
        this.advanceHeadChunk();
      }
      return view;
    }

    const assembled = Buffer.allocUnsafe(byteLength);
    let written = 0;
    while (written < byteLength) {
      const chunk = this.chunks[this.headIndex]!;
      const available = chunk.length - this.headOffset;
      const take = Math.min(byteLength - written, available);
      chunk.copy(assembled, written, this.headOffset, this.headOffset + take);
      written += take;
      this.headOffset += take;
      this.totalBytes -= take;
      if (this.headOffset === chunk.length) {
        this.advanceHeadChunk();
      }
    }
    return assembled;
  }

  private advanceHeadChunk(): void {
    this.chunks[this.headIndex] = undefined;
    this.headIndex += 1;
    this.headOffset = 0;
    if (this.headIndex === this.chunks.length) {
      this.chunks.length = 0;
      this.headIndex = 0;
    } else if (this.headIndex >= 64 && this.headIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIndex);
      this.headIndex = 0;
    }
  }
}
