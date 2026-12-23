// @vitest-environment happy-dom

import { Track } from "livekit-client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemberPresence, MemberRole, RoomType } from "@/core/types";
import {
  useRemoteParticipantAudioPreferenceStore,
  useVoiceStore,
} from "@/features/voice";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import {
  baseRoom,
  createRoomListHarness,
  joinedVoiceState,
  roomListBridgeMocks,
  type RoomListTestHarness,
} from "./room-list-test-helpers";

function voiceParticipant(userId: string) {
  return {
    user_id: userId,
    device_id: "DEVICE",
    member_id: "member-1",
    participant_identity_hints: [userId],
  };
}

describe("RoomList voice participant status indicators", () => {
  let harness: RoomListTestHarness;

  beforeEach(() => {
    useRemoteParticipantAudioPreferenceStore.setState({ preferencesByAccount: {} });
    harness = createRoomListHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("renders muted, deafened, and red LIVE badges for joined voice participants", async () => {
    const joinState = joinedVoiceState();
    joinState.data.isMuted = true;
    joinState.data.isDeafened = true;
    joinState.data.isScreenSharing = true;
    joinState.data.participants = [
      "@me:example.com:DEVICE1",
      "@alice:example.com:ALICE_DEV",
      "@bob:example.com:BOB_DEV",
      "@carol:example.com:CAROL_DEV",
    ];
    joinState.data.participantUserIds = {
      "@me:example.com:DEVICE1": "@me:example.com",
      "@alice:example.com:ALICE_DEV": "@alice:example.com",
      "@bob:example.com:BOB_DEV": "@bob:example.com",
      "@carol:example.com:CAROL_DEV": "@carol:example.com",
    };
    joinState.data.participantMuteStates = {
      "@me:example.com:DEVICE1": true,
      "@alice:example.com:ALICE_DEV": true,
      "@bob:example.com:BOB_DEV": false,
      "@carol:example.com:CAROL_DEV": false,
    };
    joinState.data.videoPublications = [
      {
        participantIdentity: "@alice:example.com:ALICE_DEV",
        trackSid: "TR_alice_screen",
        source: Track.Source.ScreenShare,
      },
      {
        participantIdentity: "@bob:example.com:BOB_DEV",
        trackSid: "TR_bob_camera",
        source: Track.Source.Camera,
      },
    ];
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@me:example.com"),
      voiceParticipant("@alice:example.com"),
      voiceParticipant("@bob:example.com"),
      voiceParticipant("@carol:example.com"),
    ]);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@bob:example.com",
        display_name: "Bob",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@carol:example.com",
        display_name: "Carol",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useVoiceStore.setState({ joinState });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Carol");

    const meRow = participantRowButton("Me");
    const meMuted = meRow?.querySelector('[data-slot="voice-participant-muted"]');
    const meDeafened = meRow?.querySelector('[data-slot="voice-participant-deafened"]');
    expect(meMuted).not.toBeNull();
    expect(meDeafened).not.toBeNull();
    expect(meMuted?.className).toContain("text-destructive");
    expect(meDeafened?.className).toContain("text-destructive");
    const meLive = meRow?.querySelector('[data-slot="voice-participant-live"]');
    expect(meLive?.textContent).toBe("LIVE");
    expect(meLive?.className).toContain("bg-destructive");
    expect(meLive?.getAttribute("aria-label")).toBe("Sharing screen");
    const meStatusSlots = Array.from(
      meRow?.querySelectorAll('[data-slot="voice-participant-status"] > [data-slot]') ?? [],
      (element) => element.getAttribute("data-slot"),
    );
    expect(meStatusSlots).toEqual([
      "voice-participant-muted",
      "voice-participant-deafened",
      "voice-participant-live",
    ]);

    const aliceRow = participantRowButton("Alice");
    expect(aliceRow?.querySelector('[data-slot="voice-participant-muted"]')).not.toBeNull();
    expect(aliceRow?.querySelector('[data-slot="voice-participant-deafened"]')).toBeNull();
    const aliceLive = aliceRow?.querySelector('[data-slot="voice-participant-live"]');
    expect(aliceLive?.textContent).toBe("LIVE");
    expect(aliceLive?.getAttribute("aria-label")).toBe("Sharing screen");

    const bobRow = participantRowButton("Bob");
    expect(bobRow?.querySelector('[data-slot="voice-participant-muted"]')).toBeNull();
    expect(bobRow?.querySelector('[data-slot="voice-participant-deafened"]')).toBeNull();
    const bobLive = bobRow?.querySelector('[data-slot="voice-participant-live"]');
    expect(bobLive?.textContent).toBe("LIVE");
    expect(bobLive?.getAttribute("aria-label")).toBe("Camera on");

    const carolRow = participantRowButton("Carol");
    expect(carolRow?.querySelector('[data-slot="voice-participant-status"]')).toBeNull();
  });

  it("keeps row click and context-menu interactions working when targeting a status badge", async () => {
    const joinState = joinedVoiceState();
    joinState.data.participants = ["@alice:example.com:ALICE_DEV"];
    joinState.data.participantUserIds = {
      "@alice:example.com:ALICE_DEV": "@alice:example.com",
    };
    joinState.data.participantMuteStates = {
      "@alice:example.com:ALICE_DEV": true,
    };
    joinState.data.videoPublications = [
      {
        participantIdentity: "@alice:example.com:ALICE_DEV",
        trackSid: "TR_alice_screen",
        source: Track.Source.ScreenShare,
      },
    ];
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@alice:example.com"),
    ]);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useVoiceStore.setState({ joinState });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Alice");

    const liveBadge = participantRowButton("Alice")?.querySelector<HTMLElement>(
      '[data-slot="voice-participant-live"]',
    );
    expect(liveBadge).not.toBeNull();

    await act(async () => {
      liveBadge?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useRoomStore.getState().activeRoomId).toBeNull();

    await act(async () => {
      liveBadge?.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 12,
        clientY: 12,
      }));
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Open DM");
    });
  });

  it("does not show live mute, deafen, or LIVE indicators on preview voice rooms", async () => {
    useRoomStore.setState((state) => ({
      ...state,
      rooms: [
        ...state.rooms,
        baseRoom({
          room_id: "!voice-2:example.com",
          display_name: "Second Voice",
          room_type: RoomType.VoipRoom,
        }),
      ],
    }));
    useSpaceStore.setState((state) => ({
      ...state,
      roomFilters: [{
        client_id: "client-1",
        space_id: "!space:example.com",
        room_ids: ["!chat:example.com", "!voice:example.com", "!voice-2:example.com"],
      }],
    }));
    roomListBridgeMocks.getRoomVoiceParticipants.mockImplementation(
      async (_clientId: string, roomId: string) => {
        if (roomId === "!voice-2:example.com") {
          return [voiceParticipant("@alice:example.com")];
        }
        return [voiceParticipant("@me:example.com")];
      },
    );
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    const joinState = joinedVoiceState("!voice:example.com");
    joinState.data.isMuted = true;
    joinState.data.isDeafened = true;
    joinState.data.isScreenSharing = true;
    useVoiceStore.setState({ joinState });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Alice");

    expect(participantRowButton("Me")?.querySelector('[data-slot="voice-participant-status"]')).not.toBeNull();
    expect(participantRowButton("Alice")?.querySelector('[data-slot="voice-participant-status"]')).toBeNull();
  });

  it("updates sidebar status indicators reactively as voice state changes", async () => {
    const joinState = joinedVoiceState();
    joinState.data.participants = ["@me:example.com:DEVICE1"];
    joinState.data.participantUserIds = {
      "@me:example.com:DEVICE1": "@me:example.com",
    };
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@me:example.com"),
    ]);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useVoiceStore.setState({ joinState });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Me");
    expect(participantRowButton("Me")?.querySelector('[data-slot="voice-participant-status"]')).toBeNull();

    await act(async () => {
      const next = joinedVoiceState();
      next.data.isMuted = true;
      useVoiceStore.setState({ joinState: next });
    });
    expect(participantRowButton("Me")?.querySelector('[data-slot="voice-participant-muted"]')).not.toBeNull();
    expect(participantRowButton("Me")?.querySelector('[data-slot="voice-participant-deafened"]')).toBeNull();

    await act(async () => {
      const next = joinedVoiceState();
      next.data.isMuted = true;
      next.data.isDeafened = true;
      next.data.isCameraSharing = true;
      useVoiceStore.setState({ joinState: next });
    });
    expect(participantRowButton("Me")?.querySelector('[data-slot="voice-participant-muted"]')).not.toBeNull();
    expect(participantRowButton("Me")?.querySelector('[data-slot="voice-participant-deafened"]')).not.toBeNull();
    expect(participantRowButton("Me")?.querySelector('[data-slot="voice-participant-live"]')?.textContent).toBe("LIVE");
  });

  it("shows Connecting and pending audio icons only on self when joining a populated voice room", async () => {
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@alice:example.com"),
    ]);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useVoiceStore.setState({
      joinState: {
        status: "loading",
        clientId: "client-1",
        roomId: "!voice:example.com",
        attemptId: "attempt-1",
        startedAt: 0,
        manualMuted: false,
        isDeafened: true,
      },
    });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Alice");

    const aliceRow = participantRowButton("Alice");
    expect(aliceRow?.textContent).not.toContain("Connecting");
    expect(aliceRow?.querySelector('[data-slot="voice-participant-status"]')).toBeNull();

    const meRow = participantRowButton("Me");
    expect(meRow?.textContent).toContain("Connecting");
    expect(meRow?.querySelector('[data-slot="voice-participant-muted"]')).not.toBeNull();
    expect(meRow?.querySelector('[data-slot="voice-participant-deafened"]')).not.toBeNull();
    expect(meRow?.querySelector('[data-slot="voice-participant-live"]')).toBeNull();
  });

  it("shows a muted-color muted icon when locally muted and red when remotely muted", async () => {
    const joinState = joinedVoiceState();
    joinState.data.participants = [
      "@me:example.com:DEVICE1",
      "@alice:example.com:ALICE_DEV",
      "@bob:example.com:BOB_DEV",
    ];
    joinState.data.participantUserIds = {
      "@me:example.com:DEVICE1": "@me:example.com",
      "@alice:example.com:ALICE_DEV": "@alice:example.com",
      "@bob:example.com:BOB_DEV": "@bob:example.com",
    };
    joinState.data.participantMuteStates = {
      "@me:example.com:DEVICE1": false,
      "@alice:example.com:ALICE_DEV": false,
      "@bob:example.com:BOB_DEV": true,
    };
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@me:example.com", true);
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@alice:example.com", true);
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@bob:example.com", true);
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@me:example.com"),
      voiceParticipant("@alice:example.com"),
      voiceParticipant("@bob:example.com"),
    ]);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@bob:example.com",
        display_name: "Bob",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useVoiceStore.setState({ joinState });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Bob");

    expect(
      participantRowButton("Me")?.querySelector('[data-slot="voice-participant-muted"]'),
    ).toBeNull();

    const aliceMuted = participantRowButton("Alice")?.querySelector(
      '[data-slot="voice-participant-muted"]',
    );
    expect(aliceMuted).not.toBeNull();
    expect(aliceMuted?.getAttribute("data-mute-scope")).toBe("local");
    expect(aliceMuted?.getAttribute("aria-label")).toBe("Locally muted");
    expect(aliceMuted?.className).toContain("text-muted-foreground");
    expect(aliceMuted?.className).not.toContain("text-destructive");

    const bobMuted = participantRowButton("Bob")?.querySelector(
      '[data-slot="voice-participant-muted"]',
    );
    expect(bobMuted).not.toBeNull();
    expect(bobMuted?.getAttribute("data-mute-scope")).toBe("remote");
    expect(bobMuted?.getAttribute("aria-label")).toBe("Muted");
    expect(bobMuted?.className).toContain("text-destructive");
    expect(bobMuted?.className).not.toContain("text-muted-foreground");
  });

  it("does not show locally muted status in sidebar preview rows before joining the voice room", async () => {
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@alice:example.com", true);
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@alice:example.com"),
    ]);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Alice");

    expect(
      participantRowButton("Alice")?.querySelector('[data-slot="voice-participant-muted"]'),
    ).toBeNull();
  });

  function participantRowButton(name: string): HTMLButtonElement | null {
    return harness.container.querySelector<HTMLButtonElement>(
      `button[aria-label="View profile for ${name}"]`,
    );
  }

  async function expectContainerText(text: string): Promise<void> {
    await vi.waitFor(() => {
      expect(harness.container.textContent).toContain(text);
    });
  }
});
