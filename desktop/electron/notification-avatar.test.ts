import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => ({
  createFromBitmap: vi.fn(),
}));

vi.mock("electron", () => ({
  nativeImage: {
    createFromBitmap: electronMocks.createFromBitmap,
  },
}));

vi.mock("./remote-image-service", async () => ({ runRemoteImage: (await import("./remote-image-process")).processRemoteImage }));

import {
  notificationAvatarPlatformPlan,
  resolveNotificationAvatarIcon,
} from "./notification-avatar";

const MATRIX_AVATAR_URL = "mxc://matrix.example.org/alice";
const NATIVE_IMAGE = {
  isEmpty: () => false,
};

describe("notification avatar platform presentation", () => {
  it("uses the native presentation supported by each desktop OS", () => {
    expect(notificationAvatarPlatformPlan("win32")).toEqual({
      presentation: "windows-app-logo",
      size: 96,
    });
    expect(notificationAvatarPlatformPlan("linux")).toEqual({
      presentation: "linux-icon",
      size: 96,
    });
    expect(notificationAvatarPlatformPlan("darwin")).toEqual({
      presentation: "attachment",
      size: 256,
    });
    expect(notificationAvatarPlatformPlan("aix")).toBeNull();
  });
});

describe("notification avatar resolution", () => {
  beforeEach(() => {
    electronMocks.createFromBitmap.mockReset();
    electronMocks.createFromBitmap.mockReturnValue(NATIVE_IMAGE);
  });

  it("fetches a crop thumbnail through the SDK and creates a circular Windows sender logo", async () => {
    const sourceBytes = await sharp({
      create: {
        background: { alpha: 1, b: 64, g: 128, r: 255 },
        channels: 4,
        height: 40,
        width: 80,
      },
    })
      .png()
      .toBuffer();
    const sidecarInvoke = vi.fn(async () => ({
      data: sourceBytes.toString("base64"),
      mimeType: "image/png",
    }));

    await expect(resolveNotificationAvatarIcon({
      avatarUrl: MATRIX_AVATAR_URL,
      clientId: "client-1",
      platform: "win32",
      sidecarInvoke,
    })).resolves.toBe(NATIVE_IMAGE);

    expect(sidecarInvoke).toHaveBeenCalledOnce();
    expect(sidecarInvoke).toHaveBeenCalledWith("fetch_media_thumbnail", {
      animated: false,
      clientId: "client-1",
      height: 96,
      method: "crop",
      url: MATRIX_AVATAR_URL,
      width: 96,
    });
    expect(electronMocks.createFromBitmap).toHaveBeenCalledOnce();

    const outputBytes = electronMocks.createFromBitmap.mock.calls[0]?.[0];
    expect(Buffer.isBuffer(outputBytes)).toBe(true);
    expect(outputBytes).toHaveLength(96 * 96 * 4);
    expect(outputBytes[3]).toBe(0);
    expect(outputBytes[(48 * 96 + 48) * 4 + 3]).toBe(255);
  });

  it("uses a larger SDK thumbnail for the macOS attachment", async () => {
    const sourceBytes = await sharp({
      create: {
        background: "blue",
        channels: 4,
        height: 20,
        width: 20,
      },
    })
      .png()
      .toBuffer();
    const sidecarInvoke = vi.fn(async () => ({
      data: sourceBytes.toString("base64"),
      mimeType: "image/png",
    }));

    await resolveNotificationAvatarIcon({
      avatarUrl: MATRIX_AVATAR_URL,
      clientId: "client-1",
      platform: "darwin",
      sidecarInvoke,
    });

    expect(sidecarInvoke).toHaveBeenCalledWith(
      "fetch_media_thumbnail",
      expect.objectContaining({ height: 256, width: 256 }),
    );
    const outputBytes = electronMocks.createFromBitmap.mock.calls[0]?.[0];
    expect(outputBytes).toHaveLength(256 * 256 * 4);
  });

  it("does not fetch absent, non-Matrix, or unsupported avatar sources", async () => {
    const sidecarInvoke = vi.fn();

    await expect(resolveNotificationAvatarIcon({
      avatarUrl: null,
      clientId: "client-1",
      platform: "linux",
      sidecarInvoke,
    })).resolves.toBeNull();
    await expect(resolveNotificationAvatarIcon({
      avatarUrl: "https://matrix.example.org/avatar",
      clientId: "client-1",
      platform: "linux",
      sidecarInvoke,
    })).resolves.toBeNull();
    await expect(resolveNotificationAvatarIcon({
      avatarUrl: MATRIX_AVATAR_URL,
      clientId: "client-1",
      platform: "aix",
      sidecarInvoke,
    })).resolves.toBeNull();

    expect(sidecarInvoke).not.toHaveBeenCalled();
    expect(electronMocks.createFromBitmap).not.toHaveBeenCalled();
  });

  it("falls back when the SDK fetch, response, or native decode fails", async () => {
    const rejectedFetch = vi.fn(async () => {
      throw new Error("media unavailable");
    });
    await expect(resolveNotificationAvatarIcon({
      avatarUrl: MATRIX_AVATAR_URL,
      clientId: "client-1",
      platform: "linux",
      sidecarInvoke: rejectedFetch,
    })).resolves.toBeNull();

    const invalidResponse = vi.fn(async () => ({ data: null }));
    await expect(resolveNotificationAvatarIcon({
      avatarUrl: MATRIX_AVATAR_URL,
      clientId: "client-1",
      platform: "linux",
      sidecarInvoke: invalidResponse,
    })).resolves.toBeNull();

    const sourceBytes = await sharp({
      create: {
        background: "green",
        channels: 4,
        height: 20,
        width: 20,
      },
    })
      .png()
      .toBuffer();
    electronMocks.createFromBitmap.mockReturnValueOnce({ isEmpty: () => true });
    const emptyNativeImage = vi.fn(async () => ({
      data: sourceBytes.toString("base64"),
      mimeType: "image/png",
    }));
    await expect(resolveNotificationAvatarIcon({
      avatarUrl: MATRIX_AVATAR_URL,
      clientId: "client-1",
      platform: "linux",
      sidecarInvoke: emptyNativeImage,
    })).resolves.toBeNull();
  });

  it("falls back when the SDK thumbnail is not ready promptly", async () => {
    const sidecarInvoke = vi.fn(
      () => new Promise<unknown>(() => undefined),
    );

    await expect(resolveNotificationAvatarIcon({
      avatarUrl: MATRIX_AVATAR_URL,
      clientId: "client-1",
      platform: "linux",
      sidecarInvoke,
      timeoutMs: 1,
    })).resolves.toBeNull();
    expect(electronMocks.createFromBitmap).not.toHaveBeenCalled();
  });
});
