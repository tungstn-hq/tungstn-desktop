// @vitest-environment happy-dom

import { Track } from "livekit-client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemberPresence, MemberRole } from "@/core/types";
import {
  selectRemoteParticipantCaptureAudioPreference,
  useRemoteParticipantAudioPreferenceStore,
  useVoiceStore,
} from "@/features/voice";
import {
  createRoomListHarness,
  joinedVoiceState,
  roomListBridgeMocks,
  type RoomListTestHarness,
} from "./room-list-test-helpers";

describe("RoomList voice participant controls", () => {
  let harness: RoomListTestHarness;

  beforeEach(() => {
    harness = createRoomListHarness();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("disables self Mute and Deafen while a voice command is pending", async () => {
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([{
      user_id: "@me:example.com",
      device_id: "DEVICE",
      member_id: "member-1",
      participant_identity_hints: ["@me:example.com"],
    }]);
    roomListBridgeMocks.getRoomMembers.mockResolvedValue([{
      user_id: "@me:example.com",
      display_name: "Me",
      avatar_url: null,
      role: MemberRole.Member,
      presence: MemberPresence.Online,
    }]);
    let resolveMuted: () => void = () => undefined;
    const pendingMuted = new Promise<void>((resolve) => {
      resolveMuted = resolve;
    });
    const setMuted = vi.fn(() => pendingMuted);
    useVoiceStore.setState({
      joinState: joinedVoiceState(),
      setMuted,
      setDeafened: vi.fn(async () => undefined),
    });

    await act(async () => {
      harness.renderRoomList();
    });
    await vi.waitFor(() => {
      expect(harness.container.textContent).toContain("Me");
    });
    const participantButton = harness.container.querySelector<HTMLButtonElement>(
      'button[aria-label="View profile for Me"]',
    );
    await openParticipantMenu(participantButton!);

    await act(async () => {
      participantMenuItem("Mute")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(setMuted).toHaveBeenCalledWith(true);

    await openParticipantMenu(participantButton!);
    await vi.waitFor(() => {
      expect(participantMenuItem("Mute")?.hasAttribute("data-disabled")).toBe(true);
      expect(participantMenuItem("Deafen")?.hasAttribute("data-disabled")).toBe(true);
    });

    await act(async () => {
      resolveMuted();
      await pendingMuted;
    });
    await vi.waitFor(() => {
      expect(participantMenuItem("Mute")?.hasAttribute("data-disabled")).toBe(false);
      expect(participantMenuItem("Deafen")?.hasAttribute("data-disabled")).toBe(false);
    });
  });

  it("shows a secondary capture-audio slider and mute toggle in the sidebar context menu when a participant shares stream audio", async () => {
    useRemoteParticipantAudioPreferenceStore.setState({
      preferencesByAccount: {},
      capturePreferencesByAccount: {},
    });
    roomListBridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@me:example.com",
        device_id: "DEVICE",
        member_id: "member-1",
        participant_identity_hints: ["@me:example.com"],
      },
      {
        user_id: "@alice:example.com",
        device_id: "ALICE_DEV",
        member_id: "member-2",
        participant_identity_hints: ["@alice:example.com:ALICE_DEV"],
      },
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
    const joinState = joinedVoiceState();
    joinState.data.participants = ["@me:example.com:DEVICE1", "@alice:example.com:ALICE_DEV"];
    joinState.data.participantUserIds = {
      "@me:example.com:DEVICE1": "@me:example.com",
      "@alice:example.com:ALICE_DEV": "@alice:example.com",
    };
    joinState.data.videoPublications = [
      {
        participantIdentity: "@alice:example.com:ALICE_DEV",
        trackSid: "TR_alice_screen",
        source: Track.Source.ScreenShare,
      },
    ];
    joinState.data.audioPublications = [
      {
        participantIdentity: "@alice:example.com:ALICE_DEV",
        trackSid: "TR_alice_screen_audio",
        source: Track.Source.ScreenShareAudio,
      },
    ];
    useVoiceStore.setState({ joinState });

    await act(async () => {
      harness.renderRoomList();
    });
    await vi.waitFor(() => {
      expect(harness.container.textContent).toContain("Alice");
    });

    const aliceButton = harness.container.querySelector<HTMLButtonElement>(
      'button[aria-label="View profile for Alice"]',
    );
    await openParticipantMenu(aliceButton!);

    expect(participantMenuItem("Volume")).toBeDefined();
    const streamVolumeItem = participantMenuItem("Stream volume");
    expect(streamVolumeItem).toBeDefined();
    expect(participantMenuItem("Mute stream")).toBeDefined();

    await act(async () => {
      streamVolumeItem?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowLeft",
      }));
    });
    expect(
      selectRemoteParticipantCaptureAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        "client-1",
        "@alice:example.com",
      ),
    ).toEqual({ volumePercent: 99, muted: false });

    await act(async () => {
      participantMenuItem("Mute stream")?.click();
    });
    expect(
      selectRemoteParticipantCaptureAudioPreference(
        useRemoteParticipantAudioPreferenceStore.getState(),
        "client-1",
        "@alice:example.com",
      ),
    ).toEqual({ volumePercent: 99, muted: true });
  });
});

async function openParticipantMenu(target: HTMLElement): Promise<void> {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      button: 2,
      clientX: 12,
      clientY: 12,
    }));
  });
  await vi.waitFor(() => {
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
  });
}

function participantMenuItem(label: string): HTMLElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLElement>(
    '[role="menuitem"], [role="menuitemcheckbox"]',
  )).find((entry) => entry.textContent?.includes(label));
}
