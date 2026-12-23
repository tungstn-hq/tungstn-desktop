import type { RoomSummary } from "@/core/types";
import { profileCache } from "@/features/profile";
import { useRoomStore } from "@/stores/room-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetCallRingingForTests,
  clearOutgoingRingForDecline,
  currentOutgoingRingForRoom,
  getDirectCallEligibilityForRinging,
  maybeStartOutgoingDirectCallRing,
  resolveOutgoingCallPresentation,
  trackOutgoingRing,
  type OutgoingCallPublisher,
} from "./call-ringing";
import type { OutgoingCallRing } from "../model/voice-types";

const bridgeMocks = vi.hoisted(() => ({
  getDirectCallEligibility: vi.fn(),
  getRoom: vi.fn(),
  getRoomMembers: vi.fn(),
  getUserProfile: vi.fn(),
  sendRtcCallDecline: vi.fn(),
  sendRtcCallNotification: vi.fn(),
}));

const callSoundMocks = vi.hoisted(() => ({
  startOutgoingDialTone: vi.fn(async () => undefined),
  stopOutgoingDialTone: vi.fn(),
}));

vi.mock("@/core/bridge/profile", () => ({
  getUserProfile: bridgeMocks.getUserProfile,
}));
vi.mock("@/core/bridge/rooms", () => ({
  getRoom: bridgeMocks.getRoom,
  getRoomMembers: bridgeMocks.getRoomMembers,
}));
vi.mock("@/core/bridge/voip", () => ({
  getDirectCallEligibility: bridgeMocks.getDirectCallEligibility,
  sendRtcCallDecline: bridgeMocks.sendRtcCallDecline,
  sendRtcCallNotification: bridgeMocks.sendRtcCallNotification,
}));
vi.mock("./call-sounds", () => callSoundMocks);

function roomSummary(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!voice:example.org",
    display_name: "Alice",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: null,
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    room_type: "Default",
    membership: "Joined",
    is_encrypted: true,
    is_direct: true,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
    ...overrides,
  };
}

function outgoingCall(
  overrides: Partial<Omit<OutgoingCallRing, "expiresAt">> = {},
): Omit<OutgoingCallRing, "expiresAt"> {
  return {
    clientId: "client-1",
    roomId: "!voice:example.org",
    notificationEventId: "$notification:example.org",
    directTargetUserId: "@alice:example.org",
    targetDisplayName: "Alice",
    targetAvatarUrl: null,
    roomDisplayName: "Alice DM",
    ...overrides,
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

describe("voice call ringing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    profileCache.reset();
    bridgeMocks.getRoom.mockResolvedValue(null);
    bridgeMocks.getRoomMembers.mockResolvedValue([]);
    bridgeMocks.getUserProfile.mockResolvedValue(null);
    bridgeMocks.sendRtcCallDecline.mockResolvedValue(undefined);
    bridgeMocks.sendRtcCallNotification.mockResolvedValue(
      "$notification:example.org",
    );
    useRoomStore.setState({ rooms: [] });
  });

  afterEach(() => {
    __resetCallRingingForTests();
    vi.useRealTimers();
    useRoomStore.setState({ rooms: [] });
  });

  it("publishes outgoing ring state, starts dial tone, and expires the ring", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const published: Array<OutgoingCallRing | null> = [];
    const publish: OutgoingCallPublisher = (call) => {
      published.push(call);
    };

    trackOutgoingRing(outgoingCall(), 1_000, publish);

    expect(callSoundMocks.startOutgoingDialTone).toHaveBeenCalledTimes(1);
    expect(currentOutgoingRingForRoom("!voice:example.org")).toMatchObject({
      notificationEventId: "$notification:example.org",
      expiresAt: Date.parse("2026-01-01T00:00:01.000Z"),
    });
    expect(published.at(-1)).toMatchObject({
      notificationEventId: "$notification:example.org",
      expiresAt: Date.parse("2026-01-01T00:00:01.000Z"),
    });

    vi.advanceTimersByTime(1_000);

    expect(published.at(-1)).toBeNull();
    expect(callSoundMocks.stopOutgoingDialTone).toHaveBeenCalled();
  });

  it("clears an outgoing ring by decline notification id", () => {
    const published: Array<OutgoingCallRing | null> = [];
    const publish: OutgoingCallPublisher = (call) => {
      published.push(call);
    };

    trackOutgoingRing(outgoingCall(), 30_000, publish);
    clearOutgoingRingForDecline("$notification:example.org", publish);

    expect(currentOutgoingRingForRoom("!voice:example.org")).toBeNull();
    expect(published.at(-1)).toBeNull();
  });

  it("resolves eligible direct call ringing target ids", async () => {
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      client_id: "client-1",
      room_id: "!voice:example.org",
      is_direct: true,
      direct_target_user_ids: ["@alice:example.org"],
      joined_member_user_ids: ["@me:example.org"],
      eligible: true,
      ineligible_reason: null,
    });

    await expect(
      getDirectCallEligibilityForRinging("client-1", "!voice:example.org"),
    ).resolves.toEqual({ directTargetUserId: "@alice:example.org" });
  });

  it("resolves outgoing call presentation from room, member, and profile data", async () => {
    useRoomStore.setState({
      rooms: [roomSummary({ display_name: "Alice DM" })],
    });
    bridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        display_name: "Alice Member",
        avatar_url: "mxc://example.org/member",
        role: "Member",
        presence: "Unknown",
      },
    ]);
    bridgeMocks.getUserProfile.mockResolvedValue({
      user_id: "@alice:example.org",
      display_name: "Alice Profile",
      avatar_url: "mxc://example.org/profile",
    });

    await expect(
      resolveOutgoingCallPresentation(
        "client-1",
        "!voice:example.org",
        "@alice:example.org",
      ),
    ).resolves.toEqual({
      targetDisplayName: "Alice Profile",
      targetAvatarUrl: "mxc://example.org/profile",
      roomDisplayName: "Alice DM",
    });
    expect(bridgeMocks.getRoom).not.toHaveBeenCalled();
  });

  it("starts outgoing direct-call ringing for an empty eligible room", async () => {
    const published: Array<OutgoingCallRing | null> = [];
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      client_id: "client-1",
      room_id: "!voice:example.org",
      is_direct: true,
      direct_target_user_ids: ["@alice:example.org"],
      joined_member_user_ids: ["@me:example.org"],
      eligible: true,
      ineligible_reason: null,
    });
    bridgeMocks.getUserProfile.mockResolvedValue({
      user_id: "@alice:example.org",
      display_name: "Alice Profile",
      avatar_url: "mxc://example.org/profile",
    });

    await maybeStartOutgoingDirectCallRing({
      clientId: "client-1",
      roomId: "!voice:example.org",
      callMemberEventId: "$member:example.org",
      existingParticipantCount: 0,
      hasRemoteParticipants: () => false,
      isActiveSession: () => true,
      publish: (call) => published.push(call),
    });
    await flushPromises();

    expect(bridgeMocks.sendRtcCallNotification).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      "@alice:example.org",
      "Audio",
      "$member:example.org",
      30_000,
    );
    expect(currentOutgoingRingForRoom("!voice:example.org")).toMatchObject({
      notificationEventId: "$notification:example.org",
      directTargetUserId: "@alice:example.org",
      targetDisplayName: "Alice Profile",
      targetAvatarUrl: "mxc://example.org/profile",
    });
    expect(published.at(-1)).toMatchObject({
      notificationEventId: "$notification:example.org",
    });
  });

  it("does not decline our own direct-call notification when the session ends before ringing is tracked", async () => {
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      client_id: "client-1",
      room_id: "!voice:example.org",
      is_direct: true,
      direct_target_user_ids: ["@alice:example.org"],
      joined_member_user_ids: ["@me:example.org"],
      eligible: true,
      ineligible_reason: null,
    });

    await maybeStartOutgoingDirectCallRing({
      clientId: "client-1",
      roomId: "!voice:example.org",
      callMemberEventId: "$member:example.org",
      existingParticipantCount: 0,
      hasRemoteParticipants: () => false,
      isActiveSession: () => false,
      publish: () => undefined,
    });
    await flushPromises();

    expect(bridgeMocks.sendRtcCallDecline).not.toHaveBeenCalled();
    expect(currentOutgoingRingForRoom("!voice:example.org")).toBeNull();
  });

  it("forwards explicit call intent to sendRtcCallNotification", async () => {
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      client_id: "client-1",
      room_id: "!voice:example.org",
      is_direct: true,
      direct_target_user_ids: ["@alice:example.org"],
      joined_member_user_ids: ["@me:example.org"],
      eligible: true,
      ineligible_reason: null,
    });

    await maybeStartOutgoingDirectCallRing({
      clientId: "client-1",
      roomId: "!voice:example.org",
      callMemberEventId: "$member:example.org",
      callIntent: "Video",
      existingParticipantCount: 0,
      hasRemoteParticipants: () => false,
      isActiveSession: () => true,
      publish: () => undefined,
    });
    await flushPromises();

    expect(bridgeMocks.sendRtcCallNotification).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      "@alice:example.org",
      "Video",
      "$member:example.org",
      30_000,
    );
  });

  it("falls back to local room member info after 1.5s when federated profile lookup stalls", async () => {
    vi.useFakeTimers();
    useRoomStore.setState({
      rooms: [roomSummary({ display_name: "Alice DM" })],
    });
    bridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@alice:unreachable.example",
        display_name: "Alice Local",
        avatar_url: "mxc://unreachable.example/local",
        role: "Member",
        presence: "Unknown",
      },
    ]);
    bridgeMocks.getUserProfile.mockImplementationOnce(() => new Promise(() => {}));

    const presentationPromise = resolveOutgoingCallPresentation(
      "client-1",
      "!voice:example.org",
      "@alice:unreachable.example",
    );

    await vi.advanceTimersByTimeAsync(1_500);
    await expect(presentationPromise).resolves.toEqual({
      targetDisplayName: "Alice Local",
      targetAvatarUrl: "mxc://unreachable.example/local",
      roomDisplayName: "Alice DM",
    });
  });
});
