// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getScreenCapturePlatform } from "./screen-capture-platform";

const displayMediaMocks = vi.hoisted(() => ({
  getDisplayMediaCaptureConfig: vi.fn(),
  listApplicationAudioStreams: vi.fn(),
  listDisplayMediaSources: vi.fn(),
  setDisplayMediaCaptureMode: vi.fn(),
  setDisplayMediaSourceSelection: vi.fn(),
}));

vi.mock("@/core/platform/display-media", () => ({
  getDisplayMediaCaptureConfig:
    displayMediaMocks.getDisplayMediaCaptureConfig,
  listApplicationAudioStreams: displayMediaMocks.listApplicationAudioStreams,
  listDisplayMediaSources: displayMediaMocks.listDisplayMediaSources,
  setDisplayMediaCaptureMode: displayMediaMocks.setDisplayMediaCaptureMode,
  setDisplayMediaSourceSelection:
    displayMediaMocks.setDisplayMediaSourceSelection,
}));

function createTrack(options: {
  deviceId?: string;
  displaySurface?: MediaTrackSettings["displaySurface"];
  kind: "audio" | "video";
  label: string;
}) {
  return {
    getSettings: () => ({
      deviceId: options.deviceId,
      displaySurface: options.displaySurface,
    }),
    kind: options.kind,
    label: options.label,
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
}

function createStream(tracks: MediaStreamTrack[]): MediaStream {
  return {
    getAudioTracks: () => tracks.filter((track) => track.kind === "audio"),
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
  } as unknown as MediaStream;
}

function installGetDisplayMedia(stream: MediaStream) {
  const getDisplayMedia = vi.fn(async () => stream);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getDisplayMedia },
  });
  return getDisplayMedia;
}

describe("source-aware Electron screen capture platform", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    displayMediaMocks.getDisplayMediaCaptureConfig.mockResolvedValue({
      captureMode: "native",
      supportsNativeSystemPicker: true,
      useCustomSourcePicker: false,
    });
    displayMediaMocks.listApplicationAudioStreams.mockResolvedValue([]);
    displayMediaMocks.listDisplayMediaSources.mockResolvedValue([]);
    displayMediaMocks.setDisplayMediaCaptureMode.mockResolvedValue(undefined);
    displayMediaMocks.setDisplayMediaSourceSelection.mockResolvedValue(
      undefined,
    );
  });

  it("uses the source-aware picker for a video-only share", async () => {
    const platform = await getScreenCapturePlatform();

    expect(platform.usesCustomSourcePicker).toBe(true);
    await platform.prepareDisplayMedia({
      audioMode: "none",
      displaySourceId: "window:42:0",
      displaySourceAppBundleId: "com.example.Player",
    });
    expect(displayMediaMocks.setDisplayMediaCaptureMode).toHaveBeenCalledWith(
      "custom",
    );
    expect(displayMediaMocks.setDisplayMediaSourceSelection).toHaveBeenCalledWith(
      {
        sourceId: "window:42:0",
        includeAudio: false,
        appBundleId: "com.example.Player",
      },
    );
  });

  it("uses the source-aware picker when source audio is requested", async () => {
    const platform = await getScreenCapturePlatform();

    expect(platform.usesCustomSourcePicker).toBe(true);
    await platform.prepareDisplayMedia({
      audioMode: "system",
      displaySourceId: "window:42:0",
      displaySourceAppBundleId: "com.example.Player",
    });
    expect(displayMediaMocks.setDisplayMediaCaptureMode).toHaveBeenCalledWith(
      "custom",
    );
    expect(displayMediaMocks.setDisplayMediaSourceSelection).toHaveBeenCalledWith(
      {
        sourceId: "window:42:0",
        includeAudio: true,
        appBundleId: "com.example.Player",
      },
    );
  });

  it("rejects a window capture that falls back to full system audio", async () => {
    const audioTrack = createTrack({
      deviceId: "loopback",
      kind: "audio",
      label: "System audio",
    });
    const videoTrack = createTrack({
      displaySurface: "window",
      kind: "video",
      label: "Window",
    });
    installGetDisplayMedia(createStream([audioTrack, videoTrack]));
    const platform = await getScreenCapturePlatform();
    await platform.prepareDisplayMedia({
      audioMode: "system",
      displaySourceId: "window:42:0",
      displaySourceAppBundleId: "com.example.Player",
    });

    await expect(
      navigator.mediaDevices.getDisplayMedia({ audio: true, video: true }),
    ).rejects.toThrow("returned full system audio");
    expect(audioTrack.stop).toHaveBeenCalledOnce();
    expect(videoTrack.stop).toHaveBeenCalledOnce();
  });

  it("allows full system audio when an entire screen was selected", async () => {
    const audioTrack = createTrack({
      deviceId: "loopback",
      kind: "audio",
      label: "System audio",
    });
    const videoTrack = createTrack({
      displaySurface: "monitor",
      kind: "video",
      label: "Screen 1",
    });
    installGetDisplayMedia(createStream([audioTrack, videoTrack]));
    const platform = await getScreenCapturePlatform();
    await platform.prepareDisplayMedia({
      audioMode: "system",
      displaySourceId: "screen:0:0",
    });

    await expect(
      navigator.mediaDevices.getDisplayMedia({ audio: true, video: true }),
    ).resolves.toBeDefined();
    expect(audioTrack.stop).not.toHaveBeenCalled();
  });

  it("uses the default platform where source-aware capture is unavailable", async () => {
    displayMediaMocks.getDisplayMediaCaptureConfig.mockResolvedValue({
      captureMode: "native",
      supportsNativeSystemPicker: false,
      useCustomSourcePicker: false,
    });
    const platform = await getScreenCapturePlatform();

    expect(platform.usesCustomSourcePicker).toBe(false);
    await platform.listSources();
    await platform.prepareDisplayMedia({ audioMode: "none" });
    expect(displayMediaMocks.listDisplayMediaSources).toHaveBeenCalledOnce();
    expect(displayMediaMocks.setDisplayMediaCaptureMode).not.toHaveBeenCalled();
  });
});
