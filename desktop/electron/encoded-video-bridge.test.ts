import { connect, type Socket } from "net";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { ChunkQueue, EncodedVideoBridgeService } from "./encoded-video-bridge";

const AUTH_MAGIC = Buffer.from("TGVIPC01", "ascii");

function connectTo(address: string): Promise<Socket> {
  const separator = address.lastIndexOf(":");
  const host = address.slice(0, separator);
  const port = Number.parseInt(address.slice(separator + 1), 10);
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port }, () => resolve(socket));
    socket.once("error", reject);
  });
}

function encodedFrameMessage(flags: number): Buffer {
  const mimeType = Buffer.from("video/AV1", "utf8");
  const trackId = Buffer.from("TR_video", "utf8");
  const data = Buffer.from([0x12, 0x34, 0x56]);
  const header = Buffer.alloc(24);
  header.writeUInt32LE(20 + mimeType.length + trackId.length + data.length, 0);
  header[4] = 1;
  header[5] = flags;
  header.writeUInt16LE(mimeType.length, 6);
  header.writeUInt16LE(trackId.length, 8);
  header.writeUInt32LE(90_000, 12);
  header.writeUInt32LE(42, 16);
  header.writeUInt32LE(data.length, 20);
  return Buffer.concat([header, mimeType, trackId, data]);
}

describe("EncodedVideoBridgeService", () => {
  it("closes an idle socket at the handshake deadline", async () => {
    const service = new EncodedVideoBridgeService({ getMainWindow: () => null, isRendererReady: () => false });
    await service.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const socket = await connectTo(service.sidecarEnvironment().TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS!);
      const closed = new Promise<void>(resolve => socket.once("close", () => resolve()));
      // Client "connect" can resolve before libuv delivers the server-side "connection" event
      // that arms the 5 s handshake deadline timer. Yield across I/O turns until armed.
      while (vi.getTimerCount() === 0 && !socket.destroyed) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(5_000);
      await closed;
    } finally {
      vi.useRealTimers();
      service.close();
    }
  });

  it.each([
    ["remote", 1, false],
    ["local preview", 5, true],
  ])("authenticates and forwards a bounded %s frame", async (_kind, flags, localPreview) => {
    const send = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      webContents: {
        isCrashed: () => false,
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        send,
      },
    } as unknown as BrowserWindow;
    const service = new EncodedVideoBridgeService({
      getMainWindow: () => mainWindow,
      isRendererReady: () => true,
    });
    await service.start();
    const environment = service.sidecarEnvironment();
    const address = environment.TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS;
    const nonce = service.sidecarNonce();
    expect(address).toBeTruthy();
    expect(nonce).toHaveLength(32);

    const socket = await connectTo(address!);
    try {
      socket.write(Buffer.concat([
        AUTH_MAGIC,
        nonce,
        encodedFrameMessage(flags),
      ]));
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      expect(send).toHaveBeenCalledWith(
        "native-encoded-video-frame",
        expect.objectContaining({
          data: Buffer.from([0x12, 0x34, 0x56]),
          ended: false,
          keyFrame: true,
          kind: "tungstn-encoded-video-frame",
          localPreview,
          mimeType: "video/AV1",
          rtpTimestamp: 90_000,
          ssrc: 42,
          trackId: "TR_video",
        }),
      );
    } finally {
      socket.destroy();
      service.close();
    }
  });

  it("reassembles handshake, length prefixes, and large payloads across fragmented chunks", async () => {
    const send = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      webContents: {
        isCrashed: () => false,
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        send,
      },
    } as unknown as BrowserWindow;
    const service = new EncodedVideoBridgeService({
      getMainWindow: () => mainWindow,
      isRendererReady: () => true,
    });
    await service.start();
    const address = service.sidecarEnvironment().TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS!;
    const nonce = service.sidecarNonce();

    const payload = Buffer.alloc(131_072);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
    const mimeType = Buffer.from("video/H264", "utf8");
    const trackId = Buffer.from("screen_share", "utf8");
    const header = Buffer.alloc(24);
    header.writeUInt32LE(20 + mimeType.length + trackId.length + payload.length, 0);
    header[4] = 1;
    header[5] = 5;
    header.writeUInt16LE(mimeType.length, 6);
    header.writeUInt16LE(trackId.length, 8);
    header.writeUInt32LE(180_000, 12);
    header.writeUInt32LE(7, 16);
    header.writeUInt32LE(payload.length, 20);
    const frame1 = Buffer.concat([header, mimeType, trackId, payload]);
    const frame2 = encodedFrameMessage(5);
    const wire = Buffer.concat([AUTH_MAGIC, nonce, frame1, frame2]);

    const socket = await connectTo(address);
    try {
      // Split handshake and first frame length prefix across 1-3 byte writes, then send
      // the large payload in 16 KiB slices.
      const splitPoints = [3, 10, 41, 43, 50, 75];
      let cursor = 0;
      for (const next of splitPoints) {
        socket.write(wire.subarray(cursor, next));
        cursor = next;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      while (cursor < wire.length) {
        const next = Math.min(wire.length, cursor + 16_384);
        socket.write(wire.subarray(cursor, next));
        cursor = next;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send).toHaveBeenNthCalledWith(
        1,
        "native-encoded-video-frame",
        expect.objectContaining({
          data: payload,
          keyFrame: true,
          localPreview: true,
          mimeType: "video/H264",
          rtpTimestamp: 180_000,
          ssrc: 7,
          trackId: "screen_share",
        }),
      );
      expect(send).toHaveBeenNthCalledWith(
        2,
        "native-encoded-video-frame",
        expect.objectContaining({
          data: Buffer.from([0x12, 0x34, 0x56]),
          keyFrame: true,
          localPreview: true,
          mimeType: "video/AV1",
          rtpTimestamp: 90_000,
          ssrc: 42,
          trackId: "TR_video",
        }),
      );
    } finally {
      socket.destroy();
      service.close();
    }
  });

  it("drops localPreview frames while the window is hidden, while forwarding ended markers and remote frames", () => {
    const send = vi.fn();
    let windowVisible = false;
    const mainWindow = {
      isDestroyed: () => false,
      webContents: {
        isCrashed: () => false,
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        send,
      },
    } as unknown as BrowserWindow;
    const service = new EncodedVideoBridgeService({
      getMainWindow: () => mainWindow,
      isRendererReady: () => true,
      isWindowVisible: () => windowVisible,
    });
    const present = (service as unknown as {
      present: (frame: {
        data: Buffer;
        ended: boolean;
        keyFrame: boolean;
        localPreview: boolean;
        kind: "tungstn-encoded-video-frame";
        mimeType: string;
        rtpTimestamp: number;
        ssrc: number;
        trackId: string;
      }) => void;
    }).present.bind(service);

    // Local preview frame dropped when window is hidden.
    present({
      data: Buffer.from([1, 2, 3]),
      ended: false,
      keyFrame: true,
      localPreview: true,
      kind: "tungstn-encoded-video-frame",
      mimeType: "video/H264",
      rtpTimestamp: 90_000,
      ssrc: 1,
      trackId: "screen_share",
    });
    expect(send).not.toHaveBeenCalled();

    // Ended marker for localPreview MUST still be forwarded when hidden.
    present({
      data: Buffer.alloc(0),
      ended: true,
      keyFrame: false,
      localPreview: true,
      kind: "tungstn-encoded-video-frame",
      mimeType: "",
      rtpTimestamp: 0,
      ssrc: 1,
      trackId: "screen_share",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(
      "native-encoded-video-frame",
      expect.objectContaining({ ended: true, localPreview: true, trackId: "screen_share" }),
    );

    // Remote frames MUST never be dropped when hidden.
    present({
      data: Buffer.from([4, 5, 6]),
      ended: false,
      keyFrame: true,
      localPreview: false,
      kind: "tungstn-encoded-video-frame",
      mimeType: "video/AV1",
      rtpTimestamp: 180_000,
      ssrc: 2,
      trackId: "TR_remote",
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      "native-encoded-video-frame",
      expect.objectContaining({ ended: false, localPreview: false, trackId: "TR_remote" }),
    );

    // Once window becomes visible again, localPreview frames are forwarded.
    windowVisible = true;
    present({
      data: Buffer.from([7, 8, 9]),
      ended: false,
      keyFrame: true,
      localPreview: true,
      kind: "tungstn-encoded-video-frame",
      mimeType: "video/H264",
      rtpTimestamp: 270_000,
      ssrc: 1,
      trackId: "screen_share",
    });
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("ChunkQueue", () => {
  it("handles zero-copy single-chunk reads, split UInt32LE prefixes, large multi-chunk assembly, and compaction", () => {
    const queue = new ChunkQueue();
    expect(queue.length).toBe(0);

    // Push empty chunk (no-op) and 1-byte chunks splitting a 4-byte LE prefix across 4 chunks.
    queue.push(Buffer.alloc(0));
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(0x1234_5678, 0);
    for (let i = 0; i < 4; i += 1) {
      queue.push(lenBuf.subarray(i, i + 1));
    }
    expect(queue.length).toBe(4);
    expect(queue.peekUInt32LE()).toBe(0x1234_5678);
    expect(queue.consume(4).equals(lenBuf)).toBe(true);
    expect(queue.length).toBe(0);

    // Single-chunk fast path returns a direct subarray without copying.
    const single = Buffer.from([10, 20, 30, 40, 50, 60]);
    queue.push(single);
    const firstPart = queue.consume(4);
    expect(firstPart.buffer).toBe(single.buffer);
    expect(firstPart).toEqual(Buffer.from([10, 20, 30, 40]));
    expect(queue.consume(2)).toEqual(Buffer.from([50, 60]));
    expect(queue.length).toBe(0);

    // Large 128 KiB payload split across 100 small chunks exercises multi-chunk assembly and compaction.
    const expected = Buffer.alloc(131_072);
    for (let i = 0; i < expected.length; i += 1) expected[i] = (i * 31) & 0xff;
    for (let offset = 0; offset < expected.length; offset += 1024) {
      queue.push(expected.subarray(offset, offset + 1024));
    }
    expect(queue.length).toBe(expected.length);
    // Drain 70 small slices first to trigger headIndex >= 64 compaction, then consume the rest.
    const out: Buffer[] = [];
    for (let i = 0; i < 70; i += 1) {
      out.push(Buffer.from(queue.consume(1024)));
    }
    out.push(Buffer.from(queue.consume(queue.length)));
    expect(queue.length).toBe(0);
    expect(Buffer.concat(out).equals(expected)).toBe(true);
  });

  it("enforces bounds preconditions on peekUInt32LE/consume and releases consumed chunk slots immediately", () => {
    const queue = new ChunkQueue();
    expect(() => queue.peekUInt32LE()).toThrow(RangeError);
    expect(queue.consume(0)).toEqual(Buffer.alloc(0));

    queue.push(Buffer.from([1, 2, 3]));
    expect(() => queue.peekUInt32LE()).toThrow(RangeError);
    expect(queue.consume(0)).toEqual(Buffer.alloc(0));
    expect(queue.length).toBe(3);

    for (const invalid of [-1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => queue.consume(invalid)).toThrow(RangeError);
    }

    // Repeated partial-tail push/consume cycles must clear consumed array slots before compaction.
    queue.consume(3);
    const backing = queue as unknown as { chunks: (Buffer | undefined)[]; headIndex: number };
    for (let i = 0; i < 40; i += 1) {
      queue.push(Buffer.alloc(16, i));
      queue.push(Buffer.alloc(8, i + 1));
      const consumed = queue.consume(20);
      expect(consumed.length).toBe(20);
      for (let slot = 0; slot < backing.headIndex; slot += 1) {
        expect(backing.chunks[slot]).toBeUndefined();
      }
      queue.consume(4);
    }
    expect(queue.length).toBe(0);
    expect(backing.chunks.length).toBe(0);
  });
});
