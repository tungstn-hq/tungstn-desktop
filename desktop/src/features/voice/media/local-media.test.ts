import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrackPublishOptions } from "livekit-client";
import { VoiceLocalMediaController } from "./local-media";
import type { VoiceMediaPreferences } from "./publish-options";
import type { ScreenShareOptions, VoiceSession } from "../model/voice-types";

const permissionMocks = vi.hoisted(() => ({
  requestCameraAccess: vi.fn(async () => undefined),
}));

const deviceMocks = vi.hoisted(() => ({
  createCameraCaptureOptions: vi.fn(() => ({ camera: true })),
  createPreferredAudioCaptureOptions: vi.fn(() => ({ microphone: true })),
  createScreenShareCaptureOptions: vi.fn(
    (_preferences: unknown, options?: ScreenShareOptions) => ({
      screen: true,
      audioMode: options?.audioMode ?? null,
    }),
  ),
}));

const publishOptionMocks = vi.hoisted(() => ({
  createCameraPublishOptionsForState: vi.fn(
    (): TrackPublishOptions => ({ videoCodec: "vp8" }),
  ),
  createScreenSharePublishOptionsForState: vi.fn(
    (): TrackPublishOptions => ({ videoCodec: "vp9" }),
  ),
}));

const screenShareMocks = vi.hoisted(() => ({
  prepareScreenShareDisplayMedia: vi.fn(async () => undefined),
  publishScreenShareInputAudioTrack: vi.fn(async () => undefined),
  releaseScreenShareInputAudioTrack: vi.fn(async () => undefined),
}));

const voiceDebugMocks = vi.hoisted(() => ({
  hasPublishedScreenShareAudio: vi.fn(() => true),
  localAudioPublicationsDebugDetails: vi.fn(() => []),
  logVoiceDebug: vi.fn(),
}));

vi.mock("@/core/platform/permissions", () => ({
  requestCameraAccess: permissionMocks.requestCameraAccess,
}));
vi.mock("./devices", () => ({
  createCameraCaptureOptions: deviceMocks.createCameraCaptureOptions,
  createPreferredAudioCaptureOptions:
    deviceMocks.createPreferredAudioCaptureOptions,
  createScreenShareCaptureOptions: deviceMocks.createScreenShareCaptureOptions,
}));
vi.mock("./publish-options", () => ({
  createCameraPublishOptionsForState:
    publishOptionMocks.createCameraPublishOptionsForState,
  createScreenSharePublishOptionsForState:
    publishOptionMocks.createScreenSharePublishOptionsForState,
}));
vi.mock("./screen-share-service", () => ({
  SOURCE_AUDIO_UNAVAILABLE_MESSAGE: "source audio unavailable",
  prepareScreenShareDisplayMedia: screenShareMocks.prepareScreenShareDisplayMedia,
  publishScreenShareInputAudioTrack:
    screenShareMocks.publishScreenShareInputAudioTrack,
  releaseScreenShareInputAudioTrack:
    screenShareMocks.releaseScreenShareInputAudioTrack,
}));
vi.mock("../model/voice-debug", () => ({
  hasPublishedScreenShareAudio: voiceDebugMocks.hasPublishedScreenShareAudio,
  localAudioPublicationsDebugDetails:
    voiceDebugMocks.localAudioPublicationsDebugDetails,
  logVoiceDebug: voiceDebugMocks.logVoiceDebug,
}));
function voiceSession(overrides: Partial<VoiceSession> = {}): VoiceSession {
  return {
    sessionId: "session-1",
    roomId: "!voice:example.org",
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: false,
    e2eeRequired: false,
    e2eeEnabled: false,
    e2eeSetup: false,
    e2eeKeyId: null,
    e2eeAuthority: null,
    e2eeVerificationRequired: false,
    e2eeError: null,
    participants: [],
    participantUserIds: {},
    activeSpeakers: [],
    participantMuteStates: {},
    isCameraSharing: false,
    isCameraSharingPending: false,
    isScreenSharing: false,
    isScreenSharingPending: false,
    mediaError: null,
    videoPublications: [],
    videoTracks: [],
    audioTracks: [],
    ...overrides,
  };
}

function mediaPreferences(
  overrides: Partial<VoiceMediaPreferences> = {},
): VoiceMediaPreferences {
  return {
    noiseSuppression: true,
    bitrate: 2_500_000,
    framerate: 30,
    codecPreference: "vp8",
    codec: "vp8",
    codecPlan: {
      codec: "vp8",
      powerEfficient: false,
      codecPreferences: [],
    },
    resolution: "720p",
    videoAdaptation: "auto",
    ...overrides,
  };
}

function createRoom() {
  return {
    localParticipant: {
      setCameraEnabled: vi.fn(async () => undefined),
      setScreenShareEnabled: vi.fn(async (): Promise<unknown> => undefined),
      setMicrophoneEnabled: vi.fn(async () => undefined),
    },
  };
}

describe("voice local media", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    voiceDebugMocks.hasPublishedScreenShareAudio.mockReturnValue(true);
  });

  it("publishes camera sharing with the selected open-call codec plan", async () => {
    const controller = new VoiceLocalMediaController();
    const room = createRoom();
    const preferences = mediaPreferences();
    const session = voiceSession();

    await controller.setCameraSharing(true, {
      room: room as never,
      preferences,
      session,
    });

    expect(permissionMocks.requestCameraAccess).toHaveBeenCalledTimes(1);
    expect(room.localParticipant.setCameraEnabled).toHaveBeenCalledWith(
      true,
      { camera: true },
      { videoCodec: "vp8" },
    );
  });

  it("leaves encrypted sender codec ownership to LiveKit", async () => {
    const controller = new VoiceLocalMediaController();
    const room = createRoom();
    publishOptionMocks.createCameraPublishOptionsForState.mockReturnValueOnce({
      videoCodec: "h264",
    });
    const preferences = mediaPreferences({
      codec: "h264",
      codecPlan: {
        codec: "h264",
        powerEfficient: true,
        codecPreferences: [
          { mimeType: "video/H264", clockRate: 90_000 },
        ],
      },
    });

    await controller.setCameraSharing(true, {
      room: room as never,
      preferences,
      session: voiceSession({ e2eeEnabled: true }),
    });

    expect(room.localParticipant.setCameraEnabled).toHaveBeenCalledWith(
      true,
      { camera: true },
      { videoCodec: "h264" },
    );
  });

  it("publishes screen sharing and reports unavailable source audio", async () => {
    const consoleWarn = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    const controller = new VoiceLocalMediaController();
    const room = createRoom();
    const preferences = mediaPreferences();
    voiceDebugMocks.hasPublishedScreenShareAudio.mockReturnValue(false);

    try {
      const result = await controller.setScreenSharing(
        true,
        { audioMode: "system", displaySourceFramerate: 144 },
        {
          room: room as never,
          preferences,
          session: voiceSession(),
        },
      );

      expect(result).toEqual({ sourceAudioUnavailable: true });
      expect(screenShareMocks.prepareScreenShareDisplayMedia).toHaveBeenCalledWith(
        { audioMode: "system", displaySourceFramerate: 144 },
      );
      expect(
        publishOptionMocks.createScreenSharePublishOptionsForState,
      ).toHaveBeenCalledWith(preferences, expect.anything(), 144);
      expect(room.localParticipant.setScreenShareEnabled).toHaveBeenCalledWith(
        true,
        { screen: true, audioMode: "system" },
        { videoCodec: "vp9" },
      );
      expect(
        screenShareMocks.publishScreenShareInputAudioTrack,
      ).toHaveBeenCalledWith(room, {
        audioMode: "system",
        displaySourceFramerate: 144,
      });
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it("cleans up screen sharing after an enable failure", async () => {
    const controller = new VoiceLocalMediaController();
    const room = createRoom();
    const error = new Error("display capture denied");
    room.localParticipant.setScreenShareEnabled.mockRejectedValueOnce(error);

    await expect(
      controller.setScreenSharing(true, undefined, {
        room: room as never,
        preferences: mediaPreferences(),
        session: voiceSession(),
      }),
    ).rejects.toThrow(error);

    expect(screenShareMocks.releaseScreenShareInputAudioTrack).toHaveBeenCalledWith(
      room,
    );
    expect(room.localParticipant.setScreenShareEnabled).toHaveBeenLastCalledWith(
      false,
    );
  });

  it("restarts active local media with updated preferences", async () => {
    const controller = new VoiceLocalMediaController();
    const room = createRoom();
    const preferences = mediaPreferences();

    await controller.setScreenSharing(
      true,
      { audioMode: "input", audioInputDeviceId: "mic-1" },
      {
        room: room as never,
        preferences,
        session: voiceSession(),
      },
    );
    vi.clearAllMocks();

    await controller.restartPublishedMediaWithPreferences({
      room: room as never,
      preferences,
      session: voiceSession({
        isCameraSharing: true,
        isScreenSharing: true,
      }),
      microphoneEnabled: false,
    });

    expect(room.localParticipant.setCameraEnabled).toHaveBeenNthCalledWith(
      1,
      false,
    );
    expect(room.localParticipant.setCameraEnabled).toHaveBeenNthCalledWith(
      2,
      true,
      { camera: true },
      { videoCodec: "vp8" },
    );
    expect(room.localParticipant.setScreenShareEnabled).toHaveBeenNthCalledWith(
      1,
      false,
    );
    expect(deviceMocks.createScreenShareCaptureOptions).toHaveBeenLastCalledWith(
      preferences,
      { audioMode: "input", audioInputDeviceId: "mic-1" },
    );
    expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(
      false,
      { microphone: true },
    );
  });
});
