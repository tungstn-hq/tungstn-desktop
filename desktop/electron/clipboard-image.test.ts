import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  isRemoteImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
  REMOTE_IMAGE_ERROR_MESSAGES,
  type RemoteImageError,
} from "./remote-image-contract";

const mocks = vi.hoisted(() => {
  class MockElectronClipboardItem {
    readonly items: Record<string, Blob | string>;
    constructor(items: Record<string, Blob | string>) {
      this.items = items;
    }
  }
  return {
    ClipboardItem: MockElectronClipboardItem,
    clipboardWrite: vi.fn(),
    runRemoteImage: vi.fn(),
  };
});

vi.mock("electron", () => ({
  ClipboardItem: mocks.ClipboardItem,
  clipboard: { write: mocks.clipboardWrite },
}));

vi.mock("./remote-image-service", () => ({
  runRemoteImage: mocks.runRemoteImage,
}));

import { writeSanitizedClipboardImage } from "./clipboard-image";

describe("writeSanitizedClipboardImage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.clipboardWrite.mockResolvedValue(undefined);
  });

  it("invokes beforeWrite after async utility-process decode and immediately before clipboard.write", async () => {
    const cleanPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const events: string[] = [];

    mocks.runRemoteImage.mockImplementationOnce(async () => {
      events.push("decode");
      return { animatedFrameOnly: true, png: cleanPng };
    });
    mocks.clipboardWrite.mockImplementationOnce(async () => {
      events.push("clipboard.write");
    });

    const result = await writeSanitizedClipboardImage(Buffer.from("input-bytes"), {
      beforeWrite: () => {
        events.push("beforeWrite");
      },
    });

    expect(result).toEqual({ animatedFrameOnly: true });
    expect(events).toEqual(["decode", "beforeWrite", "clipboard.write"]);
    expect(mocks.clipboardWrite).toHaveBeenCalledTimes(1);
    const items = mocks.clipboardWrite.mock.calls[0]?.[0] as InstanceType<
      typeof mocks.ClipboardItem
    >[];
    expect(items).toHaveLength(1);
    const blob = items[0]?.items["image/png"] as Blob;
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.type).toBe("image/png");
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual(Array.from(cleanPng));
  });

  it("aborts without calling clipboard.write when beforeWrite throws after async decode", async () => {
    const cleanPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
    mocks.runRemoteImage.mockResolvedValueOnce({ animatedFrameOnly: false, png: cleanPng });

    await expect(
      writeSanitizedClipboardImage(Buffer.from("input-bytes"), {
        beforeWrite: () => {
          throw new Error("Account retirement in progress");
        },
      }),
    ).rejects.toThrow("Account retirement in progress");

    expect(mocks.runRemoteImage).toHaveBeenCalledTimes(1);
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });

  it("rejects empty or oversized inputs and sanitizes worker errors before beforeWrite or clipboard.write", async () => {
    const beforeWrite = vi.fn();

    await expect(
      writeSanitizedClipboardImage(Buffer.alloc(0), { beforeWrite }),
    ).rejects.toMatchObject({
      code: "input_too_large",
      message: `[input_too_large] ${REMOTE_IMAGE_ERROR_MESSAGES.input_too_large}`,
    });

    const oversized = Buffer.alloc(MAX_CLIPBOARD_IMAGE_BYTES + 1);
    let oversizedErr: unknown;
    try {
      await writeSanitizedClipboardImage(oversized, { beforeWrite });
    } catch (error) {
      oversizedErr = error;
    }
    expect(isRemoteImageError(oversizedErr)).toBe(true);
    expect((oversizedErr as RemoteImageError).code).toBe("input_too_large");

    mocks.runRemoteImage.mockRejectedValueOnce(new Error("raw crash /tmp/secret.png"));
    let workerErr: unknown;
    try {
      await writeSanitizedClipboardImage(Buffer.from("valid-bytes"), { beforeWrite });
    } catch (error) {
      workerErr = error;
    }
    expect(isRemoteImageError(workerErr)).toBe(true);
    expect((workerErr as RemoteImageError).code).toBe("worker_failed");
    expect((workerErr as RemoteImageError).message).not.toContain("/tmp/secret.png");

    expect(beforeWrite).not.toHaveBeenCalled();
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });
});
