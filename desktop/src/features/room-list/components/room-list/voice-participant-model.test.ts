import { Track } from "livekit-client";
import { describe, expect, it } from "vitest";
import { MemberPresence, MemberRole, type MemberInfo, type UserProfile } from "@/core/types";
import type { VoiceSession } from "@/features/voice";
import {
  deriveVoiceSidebarParticipants,
  selectVoiceParticipantsState,
  type VoiceParticipantSession,
} from "./voice-participant-model";

const MY_PROFILE: UserProfile = {
  user_id: "@me:example.com",
  device_id: "DEVICE1",
  display_name: "Me",
  avatar_url: null,
  profile_status: null,
  profile_bio: null,
  username_style: null,
  username_style_state: "absent",
  banner_url: null,
  member_card_background: null,
  member_card_background_state: "absent",
};

const MEMBERS: MemberInfo[] = [
  {
    user_id: "@me:example.com",
    display_name: "Me",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: 0,
    is_creator: false,
  },
  {
    user_id: "@alice:example.com",
    display_name: "Alice",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: 0,
    is_creator: false,
  },
  {
    user_id: "@bob:example.com",
    display_name: "Bob",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Online,
    power_level: 0,
    is_creator: false,
  },
];

function makeSession(
  overrides: Partial<VoiceParticipantSession> = {},
): VoiceParticipantSession {
  return {
    participantUserIds: {},
    activeSpeakers: [],
    participantMuteStates: {},
    videoPublications: [],
    isMuted: false,
    isDeafened: false,
    isCameraSharing: false,
    isScreenSharing: false,
    ...overrides,
  };
}

describe("voice sidebar participant model", () => {
  it("derives muted, deafened, and live state for self and remote participants", () => {
    const participants = deriveVoiceSidebarParticipants({
      participantIds: [
        "@me:example.com:DEV1",
        "@alice:example.com:DEV1",
        "@bob:example.com:DEV1",
      ],
      members: MEMBERS,
      session: makeSession({
        participantMuteStates: {
          "@me:example.com:DEV1": false,
          "@alice:example.com:DEV1": true,
          "@bob:example.com:DEV1": false,
        },
        videoPublications: [
          {
            participantIdentity: "@alice:example.com:DEV1",
            trackSid: "TR_alice_screen",
            source: Track.Source.ScreenShare,
          },
          {
            participantIdentity: "@bob:example.com:DEV1",
            trackSid: "TR_bob_cam",
            source: Track.Source.Camera,
          },
        ],
        isMuted: false,
        isDeafened: true,
        isScreenSharing: true,
      }),
      myProfile: MY_PROFILE,
      hasLiveAudioContext: true,
    });

    expect(participants).toMatchObject([
      {
        userId: "@me:example.com",
        isSelf: true,
        isMuted: true,
        isDeafened: true,
        isLive: true,
        liveMediaKind: "screen_share",
      },
      {
        userId: "@alice:example.com",
        isSelf: false,
        isMuted: true,
        isDeafened: false,
        isLive: true,
        liveMediaKind: "screen_share",
      },
      {
        userId: "@bob:example.com",
        isSelf: false,
        isMuted: false,
        isDeafened: false,
        isLive: true,
        liveMediaKind: "camera",
      },
    ]);
  });

  it("aggregates mute and live video state across multiple identities for one Matrix user", () => {
    const participants = deriveVoiceSidebarParticipants({
      participantIds: [
        "@alice:example.com:DESKTOP",
        "opaque-alice-mobile",
        "@bob:example.com:DESKTOP",
        "opaque-bob-tablet",
      ],
      members: MEMBERS,
      session: makeSession({
        participantUserIds: {
          "@alice:example.com:DESKTOP": "@alice:example.com",
          "opaque-alice-mobile": "@alice:example.com",
          "@bob:example.com:DESKTOP": "@bob:example.com",
          "opaque-bob-tablet": "@bob:example.com",
        },
        participantMuteStates: {
          "@alice:example.com:DESKTOP": true,
          "opaque-alice-mobile": false,
          "@bob:example.com:DESKTOP": true,
          "opaque-bob-tablet": true,
        },
        videoPublications: [
          {
            participantIdentity: "@alice:example.com:DESKTOP",
            trackSid: "TR_alice_screen",
            source: Track.Source.ScreenShare,
          },
          {
            participantIdentity: "opaque-alice-mobile",
            trackSid: "TR_alice_cam",
            source: Track.Source.Camera,
          },
        ],
      }),
      myProfile: MY_PROFILE,
      hasLiveAudioContext: true,
    });

    expect(participants).toMatchObject([
      {
        userId: "@alice:example.com",
        isMuted: false,
        isDeafened: false,
        isLive: true,
        liveMediaKind: "both",
      },
      {
        userId: "@bob:example.com",
        isMuted: true,
        isDeafened: false,
        isLive: false,
        liveMediaKind: null,
      },
    ]);
  });

  it("omits live status indicators for preview rooms without a live audio context", () => {
    const participants = deriveVoiceSidebarParticipants({
      participantIds: ["@me:example.com", "@alice:example.com"],
      members: MEMBERS,
      session: makeSession({
        isMuted: true,
        isDeafened: true,
        isScreenSharing: true,
        participantMuteStates: { "@alice:example.com": true },
        videoPublications: [
          {
            participantIdentity: "@alice:example.com",
            trackSid: "TR_alice_screen",
            source: Track.Source.ScreenShare,
          },
        ],
      }),
      myProfile: MY_PROFILE,
      hasLiveAudioContext: false,
    });

    expect(participants).toMatchObject([
      {
        userId: "@me:example.com",
        isMuted: false,
        isDeafened: false,
        isLive: false,
        liveMediaKind: null,
      },
      {
        userId: "@alice:example.com",
        isMuted: false,
        isDeafened: false,
        isLive: false,
        liveMediaKind: null,
      },
    ]);
  });

  it("retains stable empty collections in selectVoiceParticipantsState when idle", () => {
    const first = selectVoiceParticipantsState({
      joinState: { status: "uninitialized" },
    });
    const second = selectVoiceParticipantsState({
      joinState: {
        status: "loading",
        clientId: "client-1",
        roomId: "!voice:example.com",
        attemptId: "attempt-1",
        startedAt: 0,
        manualMuted: false,
        isDeafened: false,
      },
    });

    expect(first.participants).toBe(second.participants);
    expect(first.participantUserIds).toBe(second.participantUserIds);
    expect(first.activeSpeakers).toBe(second.activeSpeakers);
    expect(first.participantMuteStates).toBe(second.participantMuteStates);
    expect(first.videoPublications).toBe(second.videoPublications);
    expect(first.isMuted).toBe(false);
    expect(first.isDeafened).toBe(false);
    expect(first.isCameraSharing).toBe(false);
    expect(first.isScreenSharing).toBe(false);
    expect(first.pendingManualMuted).toBe(false);
    expect(first.pendingDeafened).toBe(false);

    const session = {
      roomId: "!voice:example.com",
      participants: ["@me:example.com:DEV1"],
      participantUserIds: { "@me:example.com:DEV1": "@me:example.com" },
      activeSpeakers: [],
      participantMuteStates: { "@me:example.com:DEV1": true },
      videoPublications: [
        {
          participantIdentity: "@me:example.com:DEV1",
          trackSid: "TR_1",
          source: Track.Source.Camera,
        },
      ],
      isMuted: true,
      isDeafened: true,
      isCameraSharing: true,
      isScreenSharing: false,
    } as unknown as VoiceSession;

    expect(
      selectVoiceParticipantsState({
        joinState: { status: "success", data: session },
      }),
    ).toEqual({
      joinedRoomId: "!voice:example.com",
      joiningRoomId: null,
      localParticipantIdentity: null,
      participants: session.participants,
      participantUserIds: session.participantUserIds,
      activeSpeakers: session.activeSpeakers,
      participantMuteStates: session.participantMuteStates,
      videoPublications: session.videoPublications,
      audioPublications: [],
      isMuted: true,
      isDeafened: true,
      isCameraSharing: true,
      isScreenSharing: false,
      pendingManualMuted: false,
      pendingDeafened: false,
    });
  });

  it("derives hasCaptureAudio from screen-share and camera audio publications only in live voice context", () => {
    const participants = deriveVoiceSidebarParticipants({
      participantIds: ["@alice:example.com:DEV1", "@bob:example.com:DEV1"],
      members: MEMBERS,
      session: makeSession({
        audioPublications: [
          {
            participantIdentity: "@alice:example.com:DEV1",
            trackSid: "TR_alice_screen_audio",
            source: Track.Source.ScreenShareAudio,
          },
          {
            participantIdentity: "@bob:example.com:DEV1",
            trackSid: "TR_bob_mic",
            source: Track.Source.Microphone,
          },
        ],
      }),
      myProfile: MY_PROFILE,
      hasLiveAudioContext: true,
    });

    expect(participants).toMatchObject([
      { userId: "@alice:example.com", hasCaptureAudio: true },
      { userId: "@bob:example.com", hasCaptureAudio: false },
    ]);
  });

  it("marks only self as connecting while keeping existing preview participants in preview state", () => {
    const participants = deriveVoiceSidebarParticipants({
      participantIds: ["@alice:example.com", "@me:example.com"],
      members: MEMBERS,
      session: null,
      myProfile: MY_PROFILE,
      hasLiveAudioContext: false,
      isJoiningRoom: true,
      pendingLocalAudio: { manualMuted: false, isDeafened: true },
    });

    expect(participants).toMatchObject([
      {
        userId: "@alice:example.com",
        connectionState: "preview",
        isMuted: false,
        isDeafened: false,
        isLive: false,
      },
      {
        userId: "@me:example.com",
        connectionState: "connecting",
        isMuted: true,
        isDeafened: true,
        isLive: false,
      },
    ]);
  });
});
