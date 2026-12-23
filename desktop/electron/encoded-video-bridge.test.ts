import { connect, type Socket } from "net";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { EncodedVideoBridgeService } from "./encoded-video-bridge";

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
});
