import { Track } from "livekit-client";
import { describe, expect, it } from "vitest";
import {
  deriveVoiceParticipantStatus,
  resolveLocalVoiceAudioState,
  type VoiceParticipantStatusSession,
} from "./voice-participant-status";

function makeSession(
  overrides: Partial<VoiceParticipantStatusSession> = {},
): VoiceParticipantStatusSession {
  return {
    participantUserIds: {},
    participantMuteStates: {},
    videoPublications: [],
    isMuted: false,
    isDeafened: false,
    isCameraSharing: false,
    isScreenSharing: false,
    localParticipantIdentity: null,
    ...overrides,
  };
}

describe("voice participant status single source of truth", () => {
  it("normalizes local effective mute when deafened across connected and pending states", () => {
    expect(resolveLocalVoiceAudioState({ isMuted: false, isDeafened: true })).toEqual({
      isMuted: true,
      isDeafened: true,
    });
    expect(resolveLocalVoiceAudioState(null, { manualMuted: false, isDeafened: true })).toEqual({
      isMuted: true,
      isDeafened: true,
    });
    expect(resolveLocalVoiceAudioState(null, { manualMuted: true, isDeafened: false })).toEqual({
      isMuted: true,
      isDeafened: false,
    });
  });

  it("aggregates multi-device self mute across identities unless locally deafened", () => {
    const manuallyMutedDesktopWithUnmutedPhone = deriveVoiceParticipantStatus({
      userId: "@me:example.com",
      identities: ["@me:example.com:DESKTOP", "@me:example.com:PHONE"],
      isSelf: true,
      hasLiveAudioContext: true,
      session: makeSession({
        localParticipantIdentity: "@me:example.com:DESKTOP",
        isMuted: true,
        isDeafened: false,
        participantMuteStates: {
          "@me:example.com:DESKTOP": true,
          "@me:example.com:PHONE": false,
        },
      }),
    });
    expect(manuallyMutedDesktopWithUnmutedPhone).toMatchObject({
      isMuted: false,
      isDeafened: false,
    });

    const bothSelfDevicesMuted = deriveVoiceParticipantStatus({
      userId: "@me:example.com",
      identities: ["@me:example.com:DESKTOP", "@me:example.com:PHONE"],
      isSelf: true,
      hasLiveAudioContext: true,
      session: makeSession({
        localParticipantIdentity: "@me:example.com:DESKTOP",
        isMuted: true,
        isDeafened: false,
        participantMuteStates: {
          "@me:example.com:DESKTOP": true,
          "@me:example.com:PHONE": true,
        },
      }),
    });
    expect(bothSelfDevicesMuted).toMatchObject({
      isMuted: true,
      isDeafened: false,
    });

    const deafenedDesktopWithUnmutedPhone = deriveVoiceParticipantStatus({
      userId: "@me:example.com",
      identities: ["@me:example.com:DESKTOP", "@me:example.com:PHONE"],
      isSelf: true,
      hasLiveAudioContext: true,
      session: makeSession({
        localParticipantIdentity: "@me:example.com:DESKTOP",
        isMuted: false,
        isDeafened: true,
        participantMuteStates: {
          "@me:example.com:DESKTOP": true,
          "@me:example.com:PHONE": false,
        },
      }),
    });
    expect(deafenedDesktopWithUnmutedPhone).toMatchObject({
      isMuted: true,
      isDeafened: true,
    });
  });

  it("ignores stale local screen-share publications once local sharing is off while preserving other devices", () => {
    const stoppedLocal = deriveVoiceParticipantStatus({
      userId: "@me:example.com",
      identities: ["@me:example.com:DESKTOP"],
      isSelf: true,
      hasLiveAudioContext: true,
      session: makeSession({
        localParticipantIdentity: "@me:example.com:DESKTOP",
        isScreenSharing: false,
        videoPublications: [
          {
            participantIdentity: "@me:example.com:DESKTOP",
            trackSid: "TR_stale_local_screen",
            source: Track.Source.ScreenShare,
          },
        ],
      }),
    });
    expect(stoppedLocal).toMatchObject({
      isLive: false,
      liveMediaKind: null,
      primaryVideoPublication: null,
    });

    const otherSelfDeviceStillSharing = deriveVoiceParticipantStatus({
      userId: "@me:example.com",
      identities: ["@me:example.com:DESKTOP", "@me:example.com:PHONE"],
      isSelf: true,
      hasLiveAudioContext: true,
      session: makeSession({
        localParticipantIdentity: "@me:example.com:DESKTOP",
        isScreenSharing: false,
        videoPublications: [
          {
            participantIdentity: "@me:example.com:DESKTOP",
            trackSid: "TR_stale_local_screen",
            source: Track.Source.ScreenShare,
          },
          {
            participantIdentity: "@me:example.com:PHONE",
            trackSid: "TR_phone_cam",
            source: Track.Source.Camera,
          },
        ],
      }),
    });
    expect(otherSelfDeviceStillSharing).toMatchObject({
      isLive: true,
      liveMediaKind: "camera",
      primaryVideoPublication: {
        participantIdentity: "@me:example.com:PHONE",
        trackSid: "TR_phone_cam",
        source: Track.Source.Camera,
      },
    });
  });

  it("preserves a second self device's unmuted audio and active stream while local opaque identity is not yet resolved", () => {
    const status = deriveVoiceParticipantStatus({
      userId: "@me:example.com",
      identities: ["@me:example.com:PHONE"],
      isSelf: true,
      hasLiveAudioContext: true,
      localDeviceId: "DESKTOP",
      session: makeSession({
        localParticipantIdentity: "opaque-local-desktop",
        isMuted: true,
        isDeafened: false,
        isScreenSharing: false,
        participantMuteStates: {
          "opaque-local-desktop": true,
          "@me:example.com:PHONE": false,
        },
        videoPublications: [
          {
            participantIdentity: "@me:example.com:PHONE",
            trackSid: "TR_phone_screen",
            source: Track.Source.ScreenShare,
          },
        ],
      }),
    });

    expect(status).toMatchObject({
      isMuted: false,
      isDeafened: false,
      isLive: true,
      liveMediaKind: "screen_share",
      primaryVideoPublication: {
        participantIdentity: "@me:example.com:PHONE",
        trackSid: "TR_phone_screen",
        source: Track.Source.ScreenShare,
      },
    });
  });

  it("resolves aliased remote video publications canonically", () => {
    const status = deriveVoiceParticipantStatus({
      userId: "@alice:example.com",
      identities: ["@alice:example.com:DEV1"],
      isSelf: false,
      hasLiveAudioContext: true,
      knownUserIds: ["@alice:example.com"],
      session: makeSession({
        participantUserIds: {
          "opaque-alice-stream": "@alice:example.com",
        },
        videoPublications: [
          {
            participantIdentity: "opaque-alice-stream",
            trackSid: "TR_alice_screen",
            source: Track.Source.ScreenShare,
          },
        ],
      }),
    });
    expect(status).toMatchObject({
      isLive: true,
      liveMediaKind: "screen_share",
      primaryVideoPublication: {
        participantIdentity: "opaque-alice-stream",
        trackSid: "TR_alice_screen",
        source: Track.Source.ScreenShare,
      },
    });
  });

  it("exposes pending mute and deafen only for self while connecting", () => {
    const selfConnecting = deriveVoiceParticipantStatus({
      userId: "@me:example.com",
      identities: [],
      isSelf: true,
      hasLiveAudioContext: false,
      connectionState: "connecting",
      session: null,
      pendingLocalAudio: { manualMuted: false, isDeafened: true },
    });
    expect(selfConnecting).toMatchObject({
      isMuted: true,
      isDeafened: true,
      isLive: false,
    });

    const remotePreview = deriveVoiceParticipantStatus({
      userId: "@alice:example.com",
      identities: [],
      isSelf: false,
      hasLiveAudioContext: false,
      connectionState: "preview",
      session: null,
      pendingLocalAudio: { manualMuted: true, isDeafened: true },
    });
    expect(remotePreview).toMatchObject({
      isMuted: false,
      isDeafened: false,
      isLive: false,
    });
  });

  it("treats audioPublications as authoritative over muted audioTracks and derives captureAudioSourceKind from audio source", () => {
    const mutedBrowserCapture = deriveVoiceParticipantStatus({
      userId: "@alice:example.com",
      identities: ["@alice:example.com:DEV1"],
      isSelf: false,
      hasLiveAudioContext: true,
      session: makeSession({
        audioPublications: [],
        audioTracks: [
          {
            participantIdentity: "@alice:example.com:DEV1",
            trackSid: "TR_muted_screen_audio",
            source: Track.Source.ScreenShareAudio,
            track: {} as never,
          },
        ],
      }),
    });
    expect(mutedBrowserCapture.hasCaptureAudio).toBe(false);
    expect(mutedBrowserCapture.captureAudioSourceKind).toBeNull();

    const cameraAudioWithScreenVideo = deriveVoiceParticipantStatus({
      userId: "@alice:example.com",
      identities: ["@alice:example.com:DEV1"],
      isSelf: false,
      hasLiveAudioContext: true,
      session: makeSession({
        videoPublications: [
          {
            participantIdentity: "@alice:example.com:DEV1",
            trackSid: "TR_screen_video",
            source: Track.Source.ScreenShare,
          },
        ],
        audioPublications: [
          {
            participantIdentity: "@alice:example.com:DEV1",
            trackSid: "TR_cam_audio",
            source: Track.Source.Camera,
          },
        ],
      }),
    });
    expect(cameraAudioWithScreenVideo.hasCaptureAudio).toBe(true);
    expect(cameraAudioWithScreenVideo.liveMediaKind).toBe("screen_share");
    expect(cameraAudioWithScreenVideo.captureAudioSourceKind).toBe("camera");
  });
});
