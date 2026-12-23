// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemberPresence,
  MemberRole,
  RoomType,
  type RoomSummary,
} from "@/core/types";
import { useSoundboardStore } from "@/features/soundboard";
import { useVoiceStore, type VoiceSession } from "@/features/voice";
import type { VoiceSidebarParticipant } from "../room-list/use-voice-participants";
import { VoiceSidebarParticipantList } from "./voice-sidebar-participant-list";

vi.mock("@/features/permissions", () => ({
  useRoomPermissions: () => ({ status: "idle" }),
}));

vi.mock("@/features/user-info-popover", () => ({
  useUserInfoPopover: () => ({ open: vi.fn() }),
}));

function makeRoom(roomId: string): RoomSummary {
  return {
    client_id: "client-1",
    room_id: roomId,
    display_name: roomId,
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "11",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    room_type: RoomType.VoipRoom,
    membership: "Joined",
    is_encrypted: true,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
  };
}

function makeParticipant(hasLiveAudioContext: boolean): VoiceSidebarParticipant {
  return {
    userId: "@alice:example.org",
    participantIdentities: ["@alice:example.org:DEV1"],
    member: {
      user_id: "@alice:example.org",
      display_name: "Alice",
      avatar_url: null,
      role: MemberRole.Member,
      presence: MemberPresence.Online,
      power_level: 0,
      is_creator: false,
    },
    isSelf: false,
    hasLiveAudioContext,
    connectionState: "connected",
    isSpeaking: false,
    isMuted: false,
    isDeafened: false,
    isLive: false,
    liveMediaKind: null,
    hasCaptureAudio: false,
    captureAudioSourceKind: null,
  };
}

function makeActiveSession(roomId: string, sessionId: string): VoiceSession {
  return {
    sessionId,
    roomId,
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: true,
    e2eeRequired: true,
    e2eeEnabled: true,
    e2eeSetup: true,
    e2eeKeyId: null,
    e2eeAuthority: null,
    e2eeVerificationRequired: false,
    e2eeError: null,
    participants: ["@alice:example.org:DEV1"],
    participantUserIds: { "@alice:example.org:DEV1": "@alice:example.org" },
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

describe("VoiceSidebarParticipantList soundboard toast scoping", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useSoundboardStore.getState().reset();
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useSoundboardStore.getState().reset();
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });
  });

  it("renders active toast in joined Room A and never leaks onto unjoined Room B", async () => {
    useVoiceStore.setState({
      joinState: {
        status: "success",
        data: makeActiveSession("!room-a:example.org", "sess-a"),
      },
    });
    useSoundboardStore.setState({
      activeToasts: [
        {
          playId: "play-a",
          clientId: "client-1",
          sessionId: "sess-a",
          roomId: "!room-a:example.org",
          senderUserId: "@alice:example.org",
          senderIdentity: "@alice:example.org:DEV1",
          mxc: "mxc://example.org/airhorn",
          shortcode: "airhorn",
          body: "Airhorn",
          emoji: "🎺",
          emojiUrl: null,
          startedAtMs: 1000,
          expiresAtMs: 5000,
          isLocal: false,
        },
      ],
    });

    await act(async () => {
      root.render(
        <div>
          <div data-testid="room-a">
            <VoiceSidebarParticipantList
              ownUserId="@me:example.org"
              room={makeRoom("!room-a:example.org")}
              participants={[makeParticipant(true)]}
            />
          </div>
          <div data-testid="room-b">
            <VoiceSidebarParticipantList
              ownUserId="@me:example.org"
              room={makeRoom("!room-b:example.org")}
              participants={[makeParticipant(false)]}
            />
          </div>
        </div>,
      );
    });

    const roomAToast = container.querySelector(
      '[data-testid="room-a"] [data-slot="soundboard-avatar-toast"]',
    );
    const roomBToast = container.querySelector(
      '[data-testid="room-b"] [data-slot="soundboard-avatar-toast"]',
    );
    expect(roomAToast).not.toBeNull();
    expect(roomAToast?.textContent).toContain("Airhorn");
    expect(roomBToast).toBeNull();
  });
});
