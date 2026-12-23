// @vitest-environment happy-dom
import type { MouseEvent } from "react";
import type { UploadPurpose } from "../../../electron/preload-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consumeUploadGrant,
  discardUploadGrant,
  MAX_PREVIEW_IMAGE_BYTES,
  openUploadPicker,
  peekUploadGrant,
  takeUploadGrant,
} from "./upload-files";

interface MockPickerApi {
  pickUploadFiles: ReturnType<typeof vi.fn>;
  readPickedFileChunk: ReturnType<typeof vi.fn>;
  discardUploadFile: ReturnType<typeof vi.fn>;
}

function installElectronApi(api: MockPickerApi) {
  Object.defineProperty(window, "electronAPI", {
    value: api,
    configurable: true,
    writable: true,
  });
}

function createConnectedInputEvent(multiple = true): MouseEvent<HTMLInputElement> {
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = multiple;
  document.body.appendChild(input);
  return {
    currentTarget: input,
    preventDefault: vi.fn(),
  } as unknown as MouseEvent<HTMLInputElement>;
}

function pickFiles(
  purpose: UploadPurpose,
  multiple = true,
): Promise<File[]> {
  return new Promise((resolve, reject) => {
    openUploadPicker(
      createConnectedInputEvent(multiple),
      purpose,
      resolve,
      message => reject(new Error(message)),
    );
  });
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "electronAPI");
});

describe("upload-files platform helpers", () => {
  it("avoids IPC file readback for non-image attachments and > 64 MiB images while preserving size and grant", async () => {
    const api: MockPickerApi = {
      pickUploadFiles: vi.fn().mockResolvedValue([
        {
          grantId: "grant-video",
          filename: "recording.mkv",
          mimeType: "video/x-matroska",
          size: 1_500_000_000,
        },
        {
          grantId: "grant-huge-image",
          filename: "poster.png",
          mimeType: "image/png",
          size: MAX_PREVIEW_IMAGE_BYTES + 1,
        },
      ]),
      readPickedFileChunk: vi.fn(),
      discardUploadFile: vi.fn().mockResolvedValue(undefined),
    };
    installElectronApi(api);

    const received = await pickFiles("attachment");

    expect(api.readPickedFileChunk).not.toHaveBeenCalled();
    expect(received).toHaveLength(2);

    const [video, hugeImage] = received;
    expect(video?.name).toBe("recording.mkv");
    expect(video?.type).toBe("video/x-matroska");
    expect(video?.size).toBe(1_500_000_000);
    expect(peekUploadGrant(video!)).toEqual({ grantId: "grant-video" });
    // Peeking preserves the grant for retries until consumed or discarded.
    expect(peekUploadGrant(video!)).toEqual({ grantId: "grant-video" });

    expect(hugeImage?.name).toBe("poster.png");
    expect(hugeImage?.size).toBe(MAX_PREVIEW_IMAGE_BYTES + 1);
    expect(peekUploadGrant(hugeImage!)).toEqual({ grantId: "grant-huge-image" });

    consumeUploadGrant(video!);
    expect(() => peekUploadGrant(video!)).not.toThrow();
    expect(peekUploadGrant(video!)).toEqual({});

    discardUploadGrant(hugeImage!);
    discardUploadGrant(hugeImage!);
    expect(api.discardUploadFile).toHaveBeenCalledTimes(1);
    expect(api.discardUploadFile).toHaveBeenCalledWith("grant-huge-image");
  });

  it("reads multi-chunk previewable <= 64 MiB images and avatars, and takeUploadGrant consumes once", async () => {
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const api: MockPickerApi = {
      pickUploadFiles: vi.fn()
        .mockResolvedValueOnce([
          {
            grantId: "grant-thumb",
            filename: "photo.png",
            mimeType: "image/png",
            size: payload.byteLength,
          },
        ])
        .mockResolvedValueOnce([
          {
            grantId: "grant-avatar",
            filename: "avatar.bin",
            mimeType: "application/octet-stream",
            size: payload.byteLength,
          },
        ]),
      readPickedFileChunk: vi.fn(async (_id: string, offset: number) => payload.slice(offset, offset + 2)),
      discardUploadFile: vi.fn().mockResolvedValue(undefined),
    };
    installElectronApi(api);

    const imageEvent = createConnectedInputEvent();
    const imageFiles = await new Promise<File[]>((resolve, reject) => {
      openUploadPicker(imageEvent, "attachment", resolve, message => reject(new Error(message)));
    });

    expect(imageEvent.preventDefault).toHaveBeenCalledOnce();
    expect(api.readPickedFileChunk).toHaveBeenCalledWith("grant-thumb", 0);
    expect(api.readPickedFileChunk).toHaveBeenCalledWith("grant-thumb", 2);
    expect(imageFiles).toHaveLength(1);
    expect(imageFiles[0]?.size).toBe(4);
    expect(new Uint8Array(await imageFiles[0]!.arrayBuffer())).toEqual(payload);

    const avatarFiles = await pickFiles("avatar", false);

    expect(api.readPickedFileChunk).toHaveBeenCalledWith("grant-avatar", 0);
    expect(api.readPickedFileChunk).toHaveBeenCalledWith("grant-avatar", 2);
    expect(avatarFiles).toHaveLength(1);
    expect(avatarFiles[0]?.size).toBe(4);
    expect(new Uint8Array(await avatarFiles[0]!.arrayBuffer())).toEqual(payload);
    expect(takeUploadGrant(avatarFiles[0]!)).toEqual({ grantId: "grant-avatar" });
    expect(takeUploadGrant(avatarFiles[0]!)).toEqual({});
  });

  it("throws when an expired grant-backed-only file is peeked instead of uploading 0 bytes", async () => {
    vi.useFakeTimers();
    const api: MockPickerApi = {
      pickUploadFiles: vi.fn().mockResolvedValue([
        {
          grantId: "grant-expiring",
          filename: "archive.tar.zst",
          mimeType: "application/zstd",
          size: 500_000_000,
        },
        {
          grantId: "grant-small-img",
          filename: "pic.png",
          mimeType: "image/png",
          size: 4,
        },
      ]),
      readPickedFileChunk: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3, 4])),
      discardUploadFile: vi.fn().mockResolvedValue(undefined),
    };
    installElectronApi(api);

    const received = await pickFiles("attachment");

    const [archive, smallImg] = received;
    expect(peekUploadGrant(archive!)).toEqual({ grantId: "grant-expiring" });
    expect(peekUploadGrant(smallImg!)).toEqual({ grantId: "grant-small-img" });

    vi.advanceTimersByTime(60 * 60_000);

    expect(() => peekUploadGrant(archive!)).toThrow("Selected file expired");
    // Previewable image retained its bytes and can safely fall back to ephemeral staging.
    expect(peekUploadGrant(smallImg!)).toEqual({});
  });

  it("reads bytes for emoticon and role-icon grants so pickers can render previews", async () => {
    const payload = new Uint8Array([0x47, 0x49, 0x46, 0x38]);
    const api: MockPickerApi = {
      pickUploadFiles: vi.fn()
        .mockResolvedValueOnce([
          {
            grantId: "grant-emoticon",
            filename: "wave.gif",
            mimeType: "image/gif",
            size: payload.byteLength,
          },
        ])
        .mockResolvedValueOnce([
          {
            grantId: "grant-role-icon",
            filename: "badge.png",
            mimeType: "image/png",
            size: payload.byteLength,
          },
        ]),
      readPickedFileChunk: vi.fn().mockResolvedValue(payload),
      discardUploadFile: vi.fn().mockResolvedValue(undefined),
    };
    installElectronApi(api);

    const emoticonFiles = await pickFiles("emoticon", true);
    expect(api.pickUploadFiles).toHaveBeenCalledWith("emoticon", true);
    expect(emoticonFiles).toHaveLength(1);
    expect(new Uint8Array(await emoticonFiles[0]!.arrayBuffer())).toEqual(payload);
    expect(takeUploadGrant(emoticonFiles[0]!)).toEqual({ grantId: "grant-emoticon" });

    const roleIconFiles = await pickFiles("role-icon", false);
    expect(api.pickUploadFiles).toHaveBeenCalledWith("role-icon", false);
    expect(roleIconFiles).toHaveLength(1);
    expect(new Uint8Array(await roleIconFiles[0]!.arrayBuffer())).toEqual(payload);
    expect(takeUploadGrant(roleIconFiles[0]!)).toEqual({ grantId: "grant-role-icon" });
  });
});
