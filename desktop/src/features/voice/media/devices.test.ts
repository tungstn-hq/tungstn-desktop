import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Room } from "livekit-client";
import {
  getActiveAudioInputDeviceId,
  getActiveAudioOutputDeviceId,
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  SYSTEM_DEFAULT_VIDEO_DEVICE_ID,
  setPreferredAudioInputDeviceId,
  setPreferredAudioOutputDeviceId,
  setPreferredVideoInputDeviceId,
} from "@/shared/audio-device-service";

const livekitMocks = vi.hoisted(() => ({
  createLocalTracks: vi.fn(),
}));

const permissionMocks = vi.hoisted(() => ({
  requestMicrophoneAccess: vi.fn(),
}));

const publicationMocks = vi.hoisted(() => ({
  applyRemoteAudioOutputDeviceToElements: vi.fn(),
}));

vi.mock("livekit-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("livekit-client")>(),
  createLocalTracks: livekitMocks.createLocalTracks,
}));

vi.mock("@/core/platform/permissions", () => ({
  requestMicrophoneAccess: permissionMocks.requestMicrophoneAccess,
}));

vi.mock("./remote-audio-playback", () => ({
  applyRemoteAudioOutputDeviceToElements:
    publicationMocks.applyRemoteAudioOutputDeviceToElements,
}));

import {
  applyPreferredAudioInputDevice,
  applyPreferredAudioOutputDevice,
  applyPreferredVideoInputDevice,
  createCameraCaptureOptions,
  createLocalMicrophoneTracks,
  createPreferredAudioCaptureOptions,
  normalizeResolutionPreference,
  resolutionToCaptureResolution,
  subscribeLiveKitDevicePreferenceChanges,
} from "./devices";
import type { VoiceMediaPreferences } from "./publish-options";

function createMediaPreferences(
  overrides: Partial<VoiceMediaPreferences> = {},
): VoiceMediaPreferences {
  return {
    noiseSuppression: true,
    bitrate: 2_500_000,
    framerate: 24,
    codecPreference: "auto",
    codec: null,
    codecPlan: null,
    resolution: "720p",
    videoAdaptation: "auto",
    ...overrides,
  };
}

function createRoomMock(): {
  room: Room;
  switchActiveDevice: ReturnType<typeof vi.fn>;
} {
  const switchActiveDevice = vi.fn(async () => undefined);
  return {
    room: { switchActiveDevice } as unknown as Room,
    switchActiveDevice,
  };
}

async function settleAsyncWork(iterations = 4): Promise<void> {
  for (let i = 0; i < iterations; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("voice devices", () => {
  const microphoneTrack = { kind: "audio" };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    livekitMocks.createLocalTracks.mockResolvedValue([microphoneTrack]);
    permissionMocks.requestMicrophoneAccess.mockResolvedValue(undefined);
    publicationMocks.applyRemoteAudioOutputDeviceToElements.mockResolvedValue([]);
    setPreferredAudioInputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    setPreferredAudioOutputDeviceId(SYSTEM_DEFAULT_AUDIO_DEVICE_ID);
    setPreferredVideoInputDeviceId(SYSTEM_DEFAULT_VIDEO_DEVICE_ID);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("normalizes supported resolution preferences", () => {
    expect(normalizeResolutionPreference("480p")).toBe("480p");
    expect(normalizeResolutionPreference("1440p")).toBe("1440p");
    expect(normalizeResolutionPreference("source")).toBe("source");
    expect(normalizeResolutionPreference("4k")).toBe("720p");
    expect(normalizeResolutionPreference(null)).toBe("720p");
  });

  it("converts fixed capture resolutions to 16:9 dimensions", () => {
    expect(resolutionToCaptureResolution("1080p", 30)).toEqual({
      width: 1920,
      height: 1080,
      frameRate: 30,
    });
    expect(resolutionToCaptureResolution("source", 30)).toBeUndefined();
  });

  it("creates microphone capture options from the active input preference", () => {
    setPreferredAudioInputDeviceId("mic-2");

    expect(
      createPreferredAudioCaptureOptions({ noiseSuppression: false }),
    ).toEqual({
      deviceId: { exact: "mic-2" },
      noiseSuppression: false,
    });
  });

  it("applies preferred LiveKit devices", async () => {
    const { room, switchActiveDevice } = createRoomMock();

    await applyPreferredAudioInputDevice(room, "mic-2");
    await applyPreferredAudioOutputDevice(room, "speaker-2");
    await applyPreferredVideoInputDevice(room, "camera-2");

    expect(switchActiveDevice).toHaveBeenCalledWith(
      "audioinput",
      "mic-2",
      true,
    );
    expect(publicationMocks.applyRemoteAudioOutputDeviceToElements)
      .toHaveBeenCalledWith("speaker-2");
    expect(switchActiveDevice).toHaveBeenCalledWith(
      "audiooutput",
      "speaker-2",
    );
    expect(switchActiveDevice).toHaveBeenCalledWith(
      "videoinput",
      "camera-2",
      true,
    );
  });

  it("subscribes LiveKit device changes and can unsubscribe them", async () => {
    const { room, switchActiveDevice } = createRoomMock();
    const unsubscribe = subscribeLiveKitDevicePreferenceChanges(() => room);

    setPreferredAudioInputDeviceId("mic-3");
    setPreferredAudioOutputDeviceId("speaker-3");
    setPreferredVideoInputDeviceId("camera-3");
    await settleAsyncWork();

    expect(switchActiveDevice).toHaveBeenCalledWith(
      "audioinput",
      "mic-3",
      true,
    );
    expect(switchActiveDevice).toHaveBeenCalledWith(
      "audiooutput",
      "speaker-3",
    );
    expect(switchActiveDevice).toHaveBeenCalledWith(
      "videoinput",
      "camera-3",
      true,
    );

    unsubscribe();
    switchActiveDevice.mockClear();
    publicationMocks.applyRemoteAudioOutputDeviceToElements.mockClear();

    setPreferredAudioInputDeviceId("mic-4");
    setPreferredAudioOutputDeviceId("speaker-4");
    setPreferredVideoInputDeviceId("camera-4");
    await settleAsyncWork();

    expect(switchActiveDevice).not.toHaveBeenCalled();
    expect(publicationMocks.applyRemoteAudioOutputDeviceToElements)
      .not.toHaveBeenCalled();
  });

  it("can force microphone capture to the system default input", () => {
    setPreferredAudioInputDeviceId("mic-2");

    expect(
      createPreferredAudioCaptureOptions(
        { noiseSuppression: true },
        { useSystemDefaultInput: true },
      ),
    ).toEqual({
      noiseSuppression: true,
    });
  });

  it("creates local microphone tracks with the active input preference", async () => {
    setPreferredAudioInputDeviceId("mic-2");

    await expect(
      createLocalMicrophoneTracks({ noiseSuppression: false }),
    ).resolves.toEqual({
      tracks: [microphoneTrack],
      mediaError: null,
    });
    expect(permissionMocks.requestMicrophoneAccess).toHaveBeenCalledOnce();
    expect(livekitMocks.createLocalTracks).toHaveBeenCalledWith({
      audio: {
        deviceId: { exact: "mic-2" },
        noiseSuppression: false,
      },
      video: false,
    });
  });

  it("temporarily falls back when the selected microphone is stale", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => [
          {
            deviceId: "mic-next",
            groupId: "group-next",
            kind: "audioinput",
            label: "Desk mic",
          },
        ]),
      },
    });
    setPreferredAudioInputDeviceId("missing-mic");
    const staleDeviceError = new Error("Requested device not found");
    staleDeviceError.name = "NotFoundError";
    livekitMocks.createLocalTracks
      .mockRejectedValueOnce(staleDeviceError)
      .mockResolvedValueOnce([microphoneTrack]);

    await expect(
      createLocalMicrophoneTracks({ noiseSuppression: true }),
    ).resolves.toEqual({
      tracks: [microphoneTrack],
      mediaError: null,
    });

    expect(livekitMocks.createLocalTracks).toHaveBeenNthCalledWith(1, {
      audio: {
        deviceId: { exact: "missing-mic" },
        noiseSuppression: true,
      },
      video: false,
    });
    expect(livekitMocks.createLocalTracks).toHaveBeenNthCalledWith(2, {
      audio: {
        deviceId: { exact: "mic-next" },
        noiseSuppression: true,
      },
      video: false,
    });
    expect(getActiveAudioInputDeviceId()).toBe("mic-next");
  });

  it("temporarily falls back when the selected speaker is stale", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => [
          {
            deviceId: "speaker-next",
            groupId: "group-next",
            kind: "audiooutput",
            label: "Desk speakers",
          },
        ]),
      },
    });
    const { room, switchActiveDevice } = createRoomMock();
    const staleDeviceError = new Error("Requested device not found");
    staleDeviceError.name = "NotFoundError";
    switchActiveDevice.mockRejectedValueOnce(staleDeviceError);

    await applyPreferredAudioOutputDevice(room, "missing-speaker");

    expect(switchActiveDevice).toHaveBeenNthCalledWith(
      1,
      "audiooutput",
      "missing-speaker",
    );
    expect(switchActiveDevice).toHaveBeenNthCalledWith(
      2,
      "audiooutput",
      "speaker-next",
    );
    expect(getActiveAudioOutputDeviceId()).toBe("speaker-next");
  });

  it("returns a media error when no microphone is available", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unavailableError = new Error("No microphone found");
    unavailableError.name = "NotFoundError";
    permissionMocks.requestMicrophoneAccess.mockRejectedValueOnce(
      unavailableError,
    );

    await expect(
      createLocalMicrophoneTracks({ noiseSuppression: true }),
    ).resolves.toEqual({
      tracks: [],
      mediaError: "No microphone found",
    });
    expect(livekitMocks.createLocalTracks).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith("[voice] audio-input:unavailable", {
      error: "No microphone found",
    });
  });

  it("creates camera capture options from video preferences", () => {
    setPreferredVideoInputDeviceId("camera-2");

    expect(createCameraCaptureOptions(createMediaPreferences())).toEqual({
      deviceId: { exact: "camera-2" },
      frameRate: 24,
      resolution: { width: 1280, height: 720, frameRate: 24 },
    });
  });

  it("leaves camera resolution unconstrained for source capture", () => {
    expect(
      createCameraCaptureOptions(
        createMediaPreferences({ framerate: 60, resolution: "source" }),
      ),
    ).toEqual({
      frameRate: 60,
    });
  });

});
