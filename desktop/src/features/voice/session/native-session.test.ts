import type { VoipMediaSessionSnapshot } from "@/core/types";
import { describe, expect, it } from "vitest";
import type { VoiceSession } from "../model/voice-types";
import { applyNativeMediaSnapshot } from "./native-session";

function voiceSession(): VoiceSession {
  return {
    sessionId: "session-1",
    roomId: "!voice:example.org",
    clientId: "client-1",
    liveKitServerUrl: "",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: true,
    microphoneState: "ready",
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
  };
}

function mediaSnapshot(
  microphoneMuted: boolean,
  deafened: boolean,
  revision = 1,
): VoipMediaSessionSnapshot {
  return {
    audio: {
      deafened,
      input_device_id: null,
      microphone_muted: microphoneMuted,
      output_device_id: null,
      processing: {
        automatic_gain_control: true,
        echo_cancellation: true,
        noise_suppression: true,
      },
    },
    audio_devices: [],
    generation: 1,
    lifecycle: "joined",
    participants: [],
    revision,
    screen_share: null,
    session_id: "session-1",
  };
}

describe("native voice session audio projection", () => {
  it("projects deafen as an effective mute and restores an unmuted mic", () => {
    const deafened = applyNativeMediaSnapshot(
      voiceSession(),
      mediaSnapshot(false, true),
    );

    expect(deafened.isMuted).toBe(true);
    expect(deafened.isDeafened).toBe(true);
    expect(deafened.nativeMedia?.audio.microphone_muted).toBe(false);

    const undeafened = applyNativeMediaSnapshot(
      deafened,
      mediaSnapshot(false, false, 2),
    );

    expect(undeafened.isMuted).toBe(false);
    expect(undeafened.isDeafened).toBe(false);
  });

  it("keeps a manual microphone mute after undeafening", () => {
    const deafened = applyNativeMediaSnapshot(
      voiceSession(),
      mediaSnapshot(true, true),
    );
    const undeafened = applyNativeMediaSnapshot(
      deafened,
      mediaSnapshot(true, false, 2),
    );

    expect(undeafened.isMuted).toBe(true);
    expect(undeafened.isDeafened).toBe(false);
  });

  it("projects unmuted capture audio publications and retains array references when unchanged", () => {
    const snapshot = mediaSnapshot(false, false, 1);
    snapshot.participants = [
      {
        connection_quality: "good",
        encrypted: true,
        id: "p-alice",
        identity: "@alice:example.org:DEV1",
        local: false,
        name: "Alice",
        publications: [
          {
            encrypted: true,
            id: "TR_mic",
            kind: "audio",
            mime_type: "audio/opus",
            muted: false,
            name: "microphone",
            source: "microphone",
            subscription: "subscribed",
          },
          {
            encrypted: true,
            id: "TR_screen_audio",
            kind: "audio",
            mime_type: "audio/opus",
            muted: false,
            name: "screen_share_audio",
            source: "screen_share_audio",
            subscription: "unsubscribed",
          },
          {
            encrypted: true,
            id: "TR_muted_cam_audio",
            kind: "audio",
            mime_type: "audio/opus",
            muted: true,
            name: "camera_audio",
            source: "camera",
            subscription: "unsubscribed",
          },
        ],
        speaking: false,
        state: "active",
      },
    ];

    const first = applyNativeMediaSnapshot(voiceSession(), snapshot);
    expect(first.audioPublications).toEqual([
      {
        participantIdentity: "@alice:example.org:DEV1",
        trackSid: "TR_mic",
        source: "microphone",
      },
      {
        participantIdentity: "@alice:example.org:DEV1",
        trackSid: "TR_screen_audio",
        source: "screen_share_audio",
      },
    ]);

    const second = applyNativeMediaSnapshot(first, { ...snapshot, revision: 2 });
    expect(second.audioPublications).toBe(first.audioPublications);
  });
});
