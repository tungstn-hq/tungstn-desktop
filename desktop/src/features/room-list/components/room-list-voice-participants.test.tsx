// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRoomListHarness,
  joinedVoiceState,
  roomListBridgeMocks,
  waitForVoiceRoomEffects,
  type RoomListTestHarness,
} from "./room-list-test-helpers";
import { MemberPresence, MemberRole } from "@/core/types";
import { invalidateRoomPermissionsCache, refreshRoomPermissions } from "@/features/permissions";
import { useVoiceStore } from "@/features/voice";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { useRoomStore } from "@/stores/room-store";

function voiceParticipant(userId: string) {
  return {
    user_id: userId,
    device_id: "DEVICE",
    member_id: "member-1",
    participant_identity_hints: [userId],
  };
}

describe("RoomList voice channel rows", () => {
  let harness: RoomListTestHarness;

  beforeEach(() => {
    harness = createRoomListHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("joins the voice room when the sidebar voice channel row is clicked", async () => {
    await act(async () => {
      harness.renderRoomList();
    });
    await waitForVoiceRoomEffects();

    const button = voiceRoomButton();
    expect(button?.className).toContain("cursor-pointer");

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(useRoomStore.getState().activeRoomId).toBe("!voice:example.com");
    expect(useVoiceStore.getState().joinRoom).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.com",
    );
  });

  it("does not rejoin the current voice room when its sidebar row is clicked", async () => {
    useVoiceStore.setState({ joinState: joinedVoiceState() });

    await act(async () => {
      harness.renderRoomList();
    });
    await waitForVoiceRoomEffects();

    await act(async () => {
      voiceRoomButton()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(useRoomStore.getState().activeRoomId).toBe("!voice:example.com");
    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();
  });

  it("opens the voice room without auto-joining when can_join_voice is false", async () => {
    roomListBridgeMocks.getRoomPermissions.mockResolvedValue({
      can_invite: true,
      can_join_voice: false,
    });

    await act(async () => {
      harness.renderRoomList();
    });
    await waitForVoiceRoomEffects();

    await act(async () => {
      voiceRoomButton()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(useRoomStore.getState().activeRoomId).toBe("!voice:example.com");
    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();
  });

  it("does not auto-join a voice room if the user switched rooms while permissions were loading", async () => {
    let resolvePermissions: ((value: { can_invite: boolean; can_join_voice: boolean }) => void) | null = null;
    roomListBridgeMocks.getRoomPermissions.mockImplementation(
      (_clientId: string, roomId: string) => {
        if (roomId === "!voice:example.com") {
          return new Promise((resolve) => { resolvePermissions = resolve; });
        }
        return Promise.resolve({ can_invite: true, can_join_voice: true });
      },
    );

    await act(async () => {
      harness.renderRoomList();
    });
    await waitForVoiceRoomEffects();

    await act(async () => {
      voiceRoomButton()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(useRoomStore.getState().activeRoomId).toBe("!voice:example.com");
    expect(resolvePermissions).not.toBeNull();
    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();

    const chatButton = Array.from(harness.container.querySelectorAll<HTMLButtonElement>("button"))
      .find((entry) => entry.textContent?.includes("Chat"));
    expect(chatButton).toBeDefined();

    await act(async () => {
      chatButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(useRoomStore.getState().activeRoomId).toBe("!chat:example.com");

    await act(async () => {
      resolvePermissions?.({ can_invite: true, can_join_voice: true });
    });

    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();
  });

  it("does not auto-join when an in-flight permission fetch is superseded by a denied refresh", async () => {
    let resolveStale: ((value: { can_invite: boolean; can_join_voice: boolean }) => void) | null = null;
    let voiceFetchCount = 0;
    roomListBridgeMocks.getRoomPermissions.mockImplementation(
      (_clientId: string, roomId: string) => {
        if (roomId === "!voice:example.com") {
          voiceFetchCount += 1;
          if (voiceFetchCount === 1) {
            return new Promise((resolve) => { resolveStale = resolve; });
          }
          return Promise.resolve({ can_invite: true, can_join_voice: false });
        }
        return Promise.resolve({ can_invite: true, can_join_voice: true });
      },
    );

    await act(async () => {
      harness.renderRoomList();
    });
    await waitForVoiceRoomEffects();

    await act(async () => {
      voiceRoomButton()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(resolveStale).not.toBeNull();

    await act(async () => {
      await refreshRoomPermissions("client-1", "!voice:example.com");
    });

    await act(async () => {
      resolveStale?.({ can_invite: true, can_join_voice: true });
    });

    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();
  });

  it("does not auto-join when an in-flight permission fetch is invalidated before resolving", async () => {
    let resolveStale: ((value: { can_invite: boolean; can_join_voice: boolean }) => void) | null = null;
    roomListBridgeMocks.getRoomPermissions.mockImplementation(
      (_clientId: string, roomId: string) => {
        if (roomId === "!voice:example.com") {
          return new Promise((resolve) => { resolveStale = resolve; });
        }
        return Promise.resolve({ can_invite: true, can_join_voice: true });
      },
    );

    await act(async () => {
      harness.renderRoomList();
    });
    await waitForVoiceRoomEffects();

    await act(async () => {
      voiceRoomButton()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(resolveStale).not.toBeNull();

    await act(async () => {
      invalidateRoomPermissionsCache("client-1", "!voice:example.com");
      resolveStale?.({ can_invite: true, can_join_voice: true });
    });

    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();
  });

  it("uses the local profile avatar for the current user when room members omit it", async () => {
    const avatarUrl = avatarCacheUrl("mxc://example.com/my-avatar", { clientId: "client-1", size: "sm", thumbnail: true });
    avatarCache.markOk(avatarUrl);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: null,
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@me:example.com"),
    ]);
    useVoiceStore.setState({ joinState: joinedVoiceState() });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerImage(avatarUrl);

    expect(harness.container.textContent).toContain("Me");
  });

  it("uses the local profile display name when the room member display name is blank", async () => {
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "   ",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@me:example.com"),
    ]);
    useVoiceStore.setState({ joinState: joinedVoiceState() });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Me");

    expect(harness.container.textContent).toContain("Me");
    expect(harness.container.textContent).not.toContain("@me:example.com");
  });

  it("renders the local sidebar participant optimistically while connecting", async () => {
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: null,
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@me:example.com"),
    ]);
    useVoiceStore.setState({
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

    await act(async () => {
      harness.renderRoomList();
    });
    await waitForVoiceRoomEffects();

    expect(harness.container.textContent).toContain("Voice Lounge");
    expect(harness.container.textContent).toContain("Me");
    expect(harness.container.textContent).toContain("Connecting");

    await act(async () => {
      useVoiceStore.setState({ joinState: joinedVoiceState() });
    });

    await expectContainerText("Me");
    expect(harness.container.textContent).not.toContain("Connecting");
  });

  it("renders pre-join voice participants under voice rooms from MatrixRTC membership", async () => {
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

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Alice");

    expect(harness.container.textContent).toContain("Voice Lounge");
    expect(harness.container.textContent).toContain("Alice");
  });

  it("keeps unresolved LiveKit handover participants out of the joined-room preview", async () => {
    const transientIdentity = "opaque-livekit-transport-identity";
    const joinState = joinedVoiceState();
    joinState.data.participants = [
      "@me:example.com:DEVICE1",
      transientIdentity,
      "@alice:example.com:ALICE_DEVICE",
    ];
    joinState.data.participantUserIds = {
      "@me:example.com:DEVICE1": "@me:example.com",
      "@alice:example.com:ALICE_DEVICE": "@alice:example.com",
    };
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@me:example.com"),
      voiceParticipant("@alice:example.com"),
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
    ]);
    useVoiceStore.setState({ joinState });

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Alice");

    expect(harness.container.textContent).not.toContain(transientIdentity);
  });

  it("deduplicates multiple LiveKit identities and marks the Matrix user speaking", async () => {
    const joinState = joinedVoiceState();
    joinState.data.participants = [
      "@alice:example.com:DEVICE_A",
      "opaque-alice-device-b",
    ];
    joinState.data.participantUserIds = {
      "@alice:example.com:DEVICE_A": "@alice:example.com",
      "opaque-alice-device-b": "@alice:example.com",
    };
    joinState.data.activeSpeakers = ["opaque-alice-device-b"];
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

    const aliceButtons = Array.from(harness.container.querySelectorAll(
      'button[aria-label="View profile for Alice"]',
    ));
    expect(aliceButtons).toHaveLength(1);
    expect(aliceButtons[0]?.querySelector('[data-speaking="true"]')).not.toBeNull();
  });

  it("opens the participant profile on left click without selecting the voice room", async () => {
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

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Alice");

    const participantButton = harness.container.querySelector<HTMLButtonElement>(
      'button[aria-label="View profile for Alice"]',
    );
    await act(async () => {
      participantButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useRoomStore.getState().activeRoomId).toBeNull();
    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();
  });

  it("opens only the participant menu on right click", async () => {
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

    await act(async () => {
      harness.renderRoomList();
    });
    await expectContainerText("Alice");
    const participantButton = harness.container.querySelector<HTMLButtonElement>(
      'button[aria-label="View profile for Alice"]',
    );
    await act(async () => {
      participantButton?.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true,
        button: 2,
        clientX: 12,
        clientY: 12,
      }));
    });

    await viWaitFor(() => {
      expect(document.body.textContent).toContain("Open DM");
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(useRoomStore.getState().activeRoomId).toBeNull();
    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();
  });

  it("opens a replaced voice room without auto-joining or fetching voice permissions", async () => {
    useRoomStore.setState((state) => ({
      rooms: state.rooms.map((entry) =>
        entry.room_id === "!voice:example.com"
          ? {
              ...entry,
              upgrade: {
                predecessor_room_id: null,
                successor_room_id: "!voice-v12",
                successor_reason: "This room has been replaced",
              },
            }
          : entry,
      ),
    }));

    await act(async () => {
      harness.renderRoomList();
    });
    await waitForVoiceRoomEffects();
    roomListBridgeMocks.getRoomPermissions.mockClear();

    await act(async () => {
      voiceRoomButton()?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(useRoomStore.getState().activeRoomId).toBe("!voice:example.com");
    expect(roomListBridgeMocks.getRoomPermissions).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().joinRoom).not.toHaveBeenCalled();
  });

  function voiceRoomButton(): HTMLButtonElement | undefined {
    return Array.from(harness.container.querySelectorAll<HTMLButtonElement>("button"))
      .find((entry) => entry.textContent?.includes("Voice Lounge"));
  }

  async function expectContainerText(text: string): Promise<void> {
    await viWaitFor(() => {
      expect(harness.container.textContent).toContain(text);
    });
  }

  async function expectContainerImage(src: string): Promise<void> {
    await viWaitFor(() => {
      expect(harness.container.querySelector(`img[src="${src}"]`)).not.toBeNull();
    });
  }
});

async function viWaitFor(assertion: () => void): Promise<void> {
  await vi.waitFor(assertion);
}
