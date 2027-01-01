import { EventEmitter } from "node:events";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_IMAGE_ERROR_MESSAGES } from "./remote-image-contract";

describe("remote-image-worker", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("./remote-image-process");
    vi.restoreAllMocks();
  });

  it("returns ok response with processed PNG buffer for valid clipboard image", async () => {
    const { executeRemoteImageWorkerRequest } = await import("./remote-image-worker");
    const webpBytes = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 10, g: 20, b: 30 },
      },
    })
      .webp()
      .toBuffer();

    const response = await executeRemoteImageWorkerRequest({
      job: { kind: "clipboard" },
      bytes: webpBytes,
    });
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(Buffer.isBuffer(response.result)).toBe(true);
    }
  });

  it("preserves typed RemoteImageError code and sanitized message instead of swallowing into { ok: false }", async () => {
    const { RemoteImageError: FreshRemoteImageError } = await import("./remote-image-contract");
    vi.doMock("./remote-image-process", () => ({
      processRemoteImage: vi.fn().mockRejectedValue(
        new FreshRemoteImageError(
          "clipboard_png_too_large",
          "unsanitized /home/user/secret.png",
        ),
      ),
    }));

    const { executeRemoteImageWorkerRequest } = await import("./remote-image-worker");
    const response = await executeRemoteImageWorkerRequest({
      job: { kind: "clipboard" },
      bytes: new Uint8Array([1, 2, 3]),
    });

    expect(response).toEqual({
      ok: false,
      code: "clipboard_png_too_large",
      message: REMOTE_IMAGE_ERROR_MESSAGES.clipboard_png_too_large,
    });
  });

  it("maps unexpected errors to sanitized worker_failed without leaking paths or URLs", async () => {
    vi.doMock("./remote-image-process", () => ({
      processRemoteImage: vi.fn().mockRejectedValue(
        new Error("libvips crash on https://private.example/secret-token /tmp/leak.png"),
      ),
    }));

    const { executeRemoteImageWorkerRequest } = await import("./remote-image-worker");
    const response = await executeRemoteImageWorkerRequest({
      job: { kind: "clipboard" },
      bytes: new Uint8Array([1, 2, 3]),
    });

    expect(response).toEqual({
      ok: false,
      code: "worker_failed",
      message: REMOTE_IMAGE_ERROR_MESSAGES.worker_failed,
    });
    expect(JSON.stringify(response)).not.toContain("private.example");
    expect(JSON.stringify(response)).not.toContain("leak.png");
  });

  it("posts typed error responses over process.parentPort on message", async () => {
    const fakeParentPort = Object.assign(new EventEmitter(), {
      postMessage: vi.fn(),
    });
    const originalParentPort = Object.getOwnPropertyDescriptor(process, "parentPort");
    Object.defineProperty(process, "parentPort", {
      configurable: true,
      value: fakeParentPort,
    });

    try {
      await import("./remote-image-worker");
      fakeParentPort.emit("message", {
        data: {
          job: { kind: "clipboard" },
          bytes: Buffer.from("not-an-image"),
        },
      });
      await vi.waitFor(() => {
        expect(fakeParentPort.postMessage).toHaveBeenCalledTimes(1);
      });
      expect(fakeParentPort.postMessage).toHaveBeenCalledWith({
        ok: false,
        code: "unsupported_image",
        message: REMOTE_IMAGE_ERROR_MESSAGES.unsupported_image,
      });
    } finally {
      if (originalParentPort) {
        Object.defineProperty(process, "parentPort", originalParentPort);
      } else {
        Reflect.deleteProperty(process, "parentPort");
      }
    }
  });
});
