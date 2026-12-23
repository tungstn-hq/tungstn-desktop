import { describe, expect, it } from "vitest";
import type { VoiceSession } from "../model/voice-types";
import {
  createCameraPublishOptionsForState,
  createScreenSharePublishOptionsForState,
  type VoiceMediaPreferences,
} from "./publish-options";

function mediaPreferences(
  overrides: Partial<VoiceMediaPreferences> = {},
): VoiceMediaPreferences {
  return {
    noiseSuppression: true,
    bitrate: 2_500_000,
    framerate: 30,
    codecPreference: "h264",
    codec: "h264",
    codecPlan: {
      codec: "h264",
      powerEfficient: true,
      codecPreferences: [],
    },
    resolution: "720p",
    videoAdaptation: "auto",
    ...overrides,
  };
}

function voiceSession(overrides: Partial<VoiceSession> = {}): VoiceSession {
  return {
    e2eeRequired: false,
    e2eeEnabled: false,
    isCameraSharing: false,
    isScreenSharing: false,
    ...overrides,
  } as VoiceSession;
}

describe("voice publish options", () => {
  it("passes the selected video adaptation policy to LiveKit", () => {
    const preferences = mediaPreferences({
      videoAdaptation: "maintain-framerate-and-resolution",
    });

    expect(
      createScreenSharePublishOptionsForState(preferences, voiceSession()),
    ).toMatchObject({
      degradationPreference: "maintain-framerate-and-resolution",
    });
    expect(
      createCameraPublishOptionsForState(preferences, voiceSession()),
    ).toMatchObject({
      degradationPreference: "maintain-framerate-and-resolution",
    });
  });

  it("uses the auto-selected hardware codec for encrypted camera video", () => {
    expect(
      createCameraPublishOptionsForState(
        mediaPreferences({ codec: "h264" }),
        voiceSession({ e2eeEnabled: true }),
      ),
    ).toEqual({
      simulcast: true,
      videoCodec: "h264",
      videoEncoding: {
        maxBitrate: 2_500_000,
        maxFramerate: 30,
      },
    });
  });

  it("uses the auto-selected hardware codec for encrypted screen sharing", () => {
    expect(
      createScreenSharePublishOptionsForState(
        mediaPreferences({ codec: "h264" }),
        voiceSession({ e2eeRequired: true }),
      ),
    ).toEqual({
      simulcast: true,
      videoCodec: "h264",
      screenShareEncoding: {
        maxBitrate: 2_500_000,
        maxFramerate: 30,
      },
    });
  });

  it("leaves backup codec ownership to LiveKit for open calls", () => {
    expect(
      createScreenSharePublishOptionsForState(
        mediaPreferences({ codec: "h264" }),
        voiceSession(),
      ),
    ).toEqual({
      simulcast: true,
      videoCodec: "h264",
      screenShareEncoding: {
        maxBitrate: 2_500_000,
        maxFramerate: 30,
      },
    });
  });

  it("caps source publication at the supported output rate", () => {
    expect(
      createScreenSharePublishOptionsForState(
        mediaPreferences({ framerate: "source" }),
        voiceSession(),
        165,
      ),
    ).toMatchObject({
      screenShareEncoding: {
        maxFramerate: 60,
      },
    });
  });
});
