import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Room } from "livekit-client";

const livekitMocks = vi.hoisted(() => ({
  createLocalTracks: vi.fn(),
}));

const applicationAudioMocks = vi.hoisted(() => ({
  prepareApplicationAudioCapture: vi.fn(),
  releaseApplicationAudioCapture: vi.fn(),
  restoreApplicationAudioDefaultSource: vi.fn(),
}));

vi.mock("livekit-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("livekit-client")>(),
  createLocalTracks: livekitMocks.createLocalTracks,
}));

vi.mock("@/core/platform/application-audio", () => applicationAudioMocks);

import {
  publishScreenShareInputAudioTrack,
  releaseScreenShareInputAudioTrack,
} from "./screen-share-service";

function createRoomMock(): Room {
  return {
    localParticipant: {
      audioTrackPublications: new Map(),
      publishTrack: vi.fn(async () => undefined),
      unpublishTrack: vi.fn(async () => undefined),
    },
  } as unknown as Room;
}

function createAudioTrackMock() {
  return {
    kind: "audio",
    mediaStreamID: "stream-1",
    mediaStreamTrack: {
      id: "track-1",
      kind: "audio",
      label: "Screen audio",
      enabled: true,
      muted: false,
      readyState: "live",
    },
    source: "screen_share_audio",
    stop: vi.fn(),
  };
}

describe("screen share service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    livekitMocks.createLocalTracks.mockResolvedValue([createAudioTrackMock()]);
    applicationAudioMocks.prepareApplicationAudioCapture.mockResolvedValue({
      sourceName: "Example App",
      sourceDescription: "Example App audio",
      useDefaultDevice: false,
    });
    applicationAudioMocks.releaseApplicationAudioCapture.mockResolvedValue(
      undefined,
    );
    applicationAudioMocks.restoreApplicationAudioDefaultSource.mockResolvedValue(
      undefined,
    );
  });

  afterEach(async () => {
    await releaseScreenShareInputAudioTrack(null);
    vi.restoreAllMocks();
  });

  it("publishes selected input devices as screen-share audio", async () => {
    const room = createRoomMock();

    await publishScreenShareInputAudioTrack(room, {
      audioMode: "input",
      audioInputDeviceId: "mic-2",
    });

    expect(livekitMocks.createLocalTracks).toHaveBeenCalledWith({
      audio: {
        deviceId: { exact: "mic-2" },
        autoGainControl: false,
        echoCancellation: false,
        noiseSuppression: false,
        voiceIsolation: false,
      },
      video: false,
    });
    expect(room.localParticipant.publishTrack).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "audio" }),
      expect.objectContaining({
        audioPreset: { maxBitrate: 128_000 },
        dtx: false,
        forceStereo: true,
        red: false,
        source: "screen_share_audio",
        stream: "screen_share",
      }),
    );
  });

  it("prepares application audio and restores the default source", async () => {
    vi.stubGlobal("navigator", {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => [
          {
            deviceId: "app-audio-device",
            groupId: "app-audio-group",
            kind: "audioinput",
            label: "Example App audio",
          },
        ]),
      },
    });
    applicationAudioMocks.prepareApplicationAudioCapture.mockResolvedValueOnce({
      sourceName: "Example App",
      sourceDescription: "Example App audio",
      useDefaultDevice: true,
    });
    const room = createRoomMock();

    await publishScreenShareInputAudioTrack(room, {
      audioMode: "application",
      applicationAudioStreamId: "stream-id",
    });

    expect(
      applicationAudioMocks.prepareApplicationAudioCapture,
    ).toHaveBeenCalledWith({
      streamId: "stream-id",
    });
    expect(livekitMocks.createLocalTracks).toHaveBeenCalledWith({
      audio: {
        deviceId: "app-audio-device",
        autoGainControl: false,
        echoCancellation: false,
        noiseSuppression: false,
        voiceIsolation: false,
      },
      video: false,
    });
    expect(
      applicationAudioMocks.restoreApplicationAudioDefaultSource,
    ).toHaveBeenCalledOnce();
  });

  it("unpublishes and stops the active input audio track on release", async () => {
    const room = createRoomMock();
    const track = createAudioTrackMock();
    livekitMocks.createLocalTracks.mockResolvedValueOnce([track]);
    await publishScreenShareInputAudioTrack(room, {
      audioMode: "input",
      audioInputDeviceId: "mic-2",
    });

    await releaseScreenShareInputAudioTrack(room);

    expect(room.localParticipant.unpublishTrack).toHaveBeenCalledWith(
      track,
      true,
    );
    expect(track.stop).toHaveBeenCalledOnce();
    expect(
      applicationAudioMocks.releaseApplicationAudioCapture,
    ).toHaveBeenCalled();
  });
});
