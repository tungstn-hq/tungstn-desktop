// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { useVoiceStore } from "./voice-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import type { RoomSummary, SpaceSummary } from "@/core/types";

const bridgeMocks = vi.hoisted(() => ({
  sendRtcCallDecline: vi.fn(),
  getRoom: vi.fn(),
  getRoomVoiceParticipants: vi.fn(),
  getRoomVoiceConnectionStats: vi.fn(),
  getDirectCallEligibility: vi.fn(),
  getRoomMembers: vi.fn(),
  getUserProfile: vi.fn(),
  notifyIncomingCall: vi.fn(),
}));

const soundMocks = vi.hoisted(() => ({
  startIncomingRingtone: vi.fn(),
  stopCallSounds: vi.fn(),
}));

const aliceVoiceParticipants = [{
  user_id: "@alice:example.com",
  device_id: "DEVICE",
  member_id: "member-1",
  participant_identity_hints: ["@alice:example.com"],
}];

vi.mock("@/core/bridge/events", () => ({
  notifyIncomingCall: bridgeMocks.notifyIncomingCall,
}));
vi.mock("@/core/bridge/profile", () => ({
  getUserProfile: bridgeMocks.getUserProfile,
}));
vi.mock("@/core/bridge/rooms", () => ({
  getRoom: bridgeMocks.getRoom,
  getRoomMembers: bridgeMocks.getRoomMembers,
  getRoomVoiceParticipants: bridgeMocks.getRoomVoiceParticipants,
}));
vi.mock("@/core/bridge/voip", () => ({
  getDirectCallEligibility: bridgeMocks.getDirectCallEligibility,
  getRoomVoiceConnectionStats: bridgeMocks.getRoomVoiceConnectionStats,
  sendRtcCallDecline: bridgeMocks.sendRtcCallDecline,
}));
vi.mock("../calls/call-sounds", () => soundMocks);
vi.mock("@/features/voice/calls/call-sounds", () => soundMocks);

import { __resetRtcCallStoreForTests, useRtcCallStore } from "./rtc-call-store";
import { __resetCallLifecycleForTests, markRoomRecentlyLeft } from "../calls/call-lifecycle";
import { profileCache } from "@/features/profile";

function roomSummary(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!dm:example.com",
    display_name: "Alice",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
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

function spaceSummary(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "client-1",
    space_id: "!space:example.com",
    display_name: "Space",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    membership: "Joined",
    ...overrides,
  };
}

async function flushPromises(iterations = 24): Promise<void> {
  for (let i = 0; i < iterations; i += 1) {
    await Promise.resolve();
  }
}

describe("rtc-call-store", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    useVoiceStore.setState({
      joinState: { status: "uninitialized" },
      joinRoom: vi.fn(async () => undefined),
      leaveCall: useVoiceStore.getState().leaveCall,
      setMuted: useVoiceStore.getState().setMuted,
      setDeafened: useVoiceStore.getState().setDeafened,
      setPushToTalkConfigured: useVoiceStore.getState().setPushToTalkConfigured,
      setPushToTalkActive: useVoiceStore.getState().setPushToTalkActive,
      applySessionEnded: useVoiceStore.getState().applySessionEnded,
      applyE2eeStatus: useVoiceStore.getState().applyE2eeStatus,
      applyMediaSnapshot: useVoiceStore.getState().applyMediaSnapshot,
      applyE2eeVerificationRequired: useVoiceStore.getState().applyE2eeVerificationRequired,
      applyE2eeError: useVoiceStore.getState().applyE2eeError,
    });
    void useVoiceStore.getState().setPushToTalkConfigured(false);
    useRoomStore.setState({
      rooms: [],
      activeRoomId: null,
      isLoading: false,
      reset: useRoomStore.getState().reset,
      fetchRooms: useRoomStore.getState().fetchRooms,
      setActiveRoom: useRoomStore.getState().setActiveRoom,
      sendMessage: useRoomStore.getState().sendMessage,
    });
    useSpaceStore.setState({
      spaces: [],
      activeSpaceId: null,
      activeMetaSpace: null,
      isLoading: false,
      hasInitialized: true,
      reset: useSpaceStore.getState().reset,
      fetchSpaces: useSpaceStore.getState().fetchSpaces,
      setActiveSpace: useSpaceStore.getState().setActiveSpace,
      setActiveOtherRooms: useSpaceStore.getState().setActiveOtherRooms,
      joinByAddress: useSpaceStore.getState().joinByAddress,
    });
    __resetRtcCallStoreForTests();
    __resetCallLifecycleForTests();
    profileCache.reset();
    bridgeMocks.getRoom.mockResolvedValue(null);
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      client_id: "client-1",
      room_id: "!dm:example.com",
      is_direct: true,
      direct_target_user_ids: ["@alice:example.com"],
      joined_member_user_ids: ["@alice:example.com", "@me:example.com"],
      eligible: true,
      ineligible_reason: null,
    });
    bridgeMocks.getRoomMembers.mockResolvedValue([{
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: null,
      role: "Member",
      presence: "Unknown",
    }]);
    bridgeMocks.getUserProfile.mockResolvedValue({
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: "mxc://example.com/alice",
      profile_status: null,
      profile_bio: null,
    });
  });

  it.each([[0, 1_000], [2_147_483_647, 120_000], [0xffffffff, 120_000], [2 ** 64, 120_000]])(
    "expires a call with lifetime %s after %s ms",
    async (input, bounded) => {
      vi.useFakeTimers();
      useRtcCallStore.getState().applyIncoming("client-1", "!dm:example.com", "$notif", "@alice:example.com", input);
      await flushPromises();
      expect(useRtcCallStore.getState().call?.expiresAt).toBe(Date.now() + bounded);
      await vi.advanceTimersByTimeAsync(bounded - 1);
      expect(useRtcCallStore.getState().call).toBeTruthy();
      await vi.advanceTimersByTimeAsync(1);
      expect(useRtcCallStore.getState().call).toBeNull();
    },
  );

  it("surfaces the window and fires an OS notification on push-driven incoming calls", async () => {
    useRoomStore.setState({ rooms: [roomSummary()] });

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$notif", "@alice:example.com", 60_000);
    await flushPromises();

    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledWith({
      avatarUrl: "mxc://example.com/alice",
      clientId: "client-1",
      title: "Incoming call from Alice",
      body: "Voice call",
      roomId: "!dm:example.com",
      callerEventId: "$notif",
    });
  });

  it("falls back to the caller's Matrix ID when the room has no display name", async () => {
    useRoomStore.setState({ rooms: [] });
    bridgeMocks.getRoomMembers.mockResolvedValue([]);
    bridgeMocks.getUserProfile.mockResolvedValue(null);

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$notif", "@alice:example.com", 60_000);
    await flushPromises();

    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Incoming call from @alice:example.com" }),
    );
  });

  it("fires an OS notification on membership-driven incoming calls", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue(aliceVoiceParticipants);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");

    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: "client-1",
        title: "Incoming call from Alice",
        roomId: "!dm:example.com",
        callerEventId: null,
      }),
    );
  });

  it("ignores known spaces when refreshing membership-driven direct calls", async () => {
    useSpaceStore.setState({
      spaces: [spaceSummary()],
    });

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!space:example.com");

    expect(bridgeMocks.getRoom).not.toHaveBeenCalled();
    expect(bridgeMocks.getRoomVoiceParticipants).not.toHaveBeenCalled();
    expect(useRtcCallStore.getState().call).toBeNull();
  });

  it("does not re-notify when refreshDirectRoomCall only updates the callerId on an existing call", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    bridgeMocks.getRoomVoiceParticipants
      .mockResolvedValueOnce(["@alice:example.com"])
      .mockResolvedValueOnce(["@alice:example.com"]);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    bridgeMocks.notifyIncomingCall.mockClear();
    soundMocks.startIncomingRingtone.mockClear();

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");

    expect(bridgeMocks.notifyIncomingCall).not.toHaveBeenCalled();
    expect(soundMocks.startIncomingRingtone).not.toHaveBeenCalled();
  });

  it("does not re-ring when a membership-discovered call is upgraded by a notification", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue(aliceVoiceParticipants);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledTimes(1);

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$notif", "@alice:example.com", 60_000);
    await flushPromises();

    expect(useRtcCallStore.getState().call?.notificationEventId).toBe("$notif");
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledTimes(1);
  });

  it("expires stale incoming MatrixRTC notifications using their lifetime", async () => {
    vi.useFakeTimers();

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!room:example.com", "$notif", "@alice:example.com", 2_500);
    await flushPromises();

    expect(useRtcCallStore.getState().call?.notificationEventId).toBe("$notif");
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_500);
    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.stopCallSounds).toHaveBeenCalled();
  });

  it("joins room voice on accept, selects that room, and clears the incoming notification", async () => {
    const joinRoom = vi.fn(async () => undefined);
    useVoiceStore.setState({ joinState: { status: "uninitialized" }, joinRoom });

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!room:example.com", "$notif", "@alice:example.com", 60_000);
    await flushPromises();

    await useRtcCallStore.getState().acceptCall();

    expect(joinRoom).toHaveBeenCalledWith("client-1", "!room:example.com");
    expect(useRoomStore.getState().activeRoomId).toBe("!room:example.com");
    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.stopCallSounds).toHaveBeenCalled();
  });

  it("does not switch rooms when accepting the call fails", async () => {
    const joinRoom = vi.fn(async () => {
      throw new Error("join failed");
    });
    useRoomStore.setState({ activeRoomId: "!other:example.com" });
    useVoiceStore.setState({ joinState: { status: "uninitialized" }, joinRoom });

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!room:example.com", "$notif", "@alice:example.com", 60_000);
    await flushPromises();

    await expect(useRtcCallStore.getState().acceptCall()).rejects.toThrow("join failed");

    expect(useRoomStore.getState().activeRoomId).toBe("!other:example.com");
    expect(useRtcCallStore.getState().call?.roomId).toBe("!room:example.com");
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(2);
  });

  it("declines MatrixRTC notifications through the bridge", async () => {
    bridgeMocks.sendRtcCallDecline.mockResolvedValue(undefined);

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!room:example.com", "$notif", "@alice:example.com", 60_000);
    await flushPromises();

    await useRtcCallStore.getState().rejectCall();

    expect(bridgeMocks.sendRtcCallDecline).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "$notif",
    );
    expect(useRtcCallStore.getState().call).toBeNull();
    expect(useRtcCallStore.getState().locallyDeclinedNotificationEventIds.has("$notif")).toBe(true);
  });

  it("surfaces an incoming DM call when MatrixRTC membership appears without a notification", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue(aliceVoiceParticipants);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");

    expect(useRtcCallStore.getState().call).toMatchObject({
      roomId: "!dm:example.com",
      callerId: "@alice:example.com",
      notificationEventId: null,
      status: "incoming",
    });
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(1);
  });

  it("clears a membership-driven incoming DM call when participants leave", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    bridgeMocks.getRoomVoiceParticipants
      .mockResolvedValueOnce(["@alice:example.com"])
      .mockResolvedValueOnce([]);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");

    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.stopCallSounds).toHaveBeenCalled();
  });

  it("does not re-ring a 1:1 room whose voice session was just ended", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    // Simulate the race: the MatrixRTC membership removal hasn't propagated,
    // so the participants list still shows the (now-departed) remote peer.
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue(aliceVoiceParticipants);

    markRoomRecentlyLeft("!dm:example.com");
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");

    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.startIncomingRingtone).not.toHaveBeenCalled();
    expect(bridgeMocks.getRoomVoiceParticipants).not.toHaveBeenCalled();
  });

  it("rejects a membership-driven incoming DM call locally when no notification event exists", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue(aliceVoiceParticipants);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    await useRtcCallStore.getState().rejectCall();

    expect(bridgeMocks.sendRtcCallDecline).not.toHaveBeenCalled();
    expect(useRtcCallStore.getState().call).toBeNull();
  });

  it("resets incoming ringtone tracking when a call expires so a subsequent call in the same room rings again", async () => {
    vi.useFakeTimers();
    try {
      useRtcCallStore
        .getState()
        .applyIncoming("client-1", "!room:example.com", "$notif-1", "@alice:example.com", 5_000);
      await flushPromises();
      expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(5_001);
      expect(useRtcCallStore.getState().call).toBeNull();
      expect(soundMocks.stopCallSounds).toHaveBeenCalled();

      // A subsequent call in the same room with the same notification key (or null) must ring again.
      soundMocks.startIncomingRingtone.mockClear();
      useRtcCallStore
        .getState()
        .applyIncoming("client-1", "!room:example.com", "$notif-1", "@alice:example.com", 5_000);
      await flushPromises();
      expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves incoming video call intent in notifications and forwards it on accept", async () => {
    const joinRoom = vi.fn(async () => undefined);
    useVoiceStore.setState({ joinState: { status: "uninitialized" }, joinRoom });
    useRoomStore.setState({ rooms: [roomSummary()] });

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$notif", "@alice:example.com", 60_000, "rtc", "Video");
    await flushPromises();

    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Video call" }),
    );

    await useRtcCallStore.getState().acceptCall();

    expect(joinRoom).toHaveBeenCalledWith("client-1", "!dm:example.com", {
      callIntent: "Video",
    });
  });

  it("dismisses a notification-driven incoming call once caller membership is observed and then cleared", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$notif", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();

    // Unrelated sync refresh before caller membership has synced should not cancel prematurely.
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce([]);
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    expect(useRtcCallStore.getState().call?.notificationEventId).toBe("$notif");

    // Once caller membership is observed, leaving dismisses immediately without self-decline.
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce(aliceVoiceParticipants);
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    expect(useRtcCallStore.getState().call?.callerMembershipSeen).toBe(true);

    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce([]);
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.stopCallSounds).toHaveBeenCalled();
  });

  it("dismisses a notification-driven incoming call on an explicit membership change to empty", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$notif", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();

    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce([]);
    await useRtcCallStore
      .getState()
      .refreshDirectRoomCall("client-1", "!dm:example.com", { fromMembershipChange: true });
    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.stopCallSounds).toHaveBeenCalled();
  });

  it("dismisses a freshly redialed notification call even during the recently-left grace window", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    markRoomRecentlyLeft("!dm:example.com");

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$recall", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();
    expect(useRtcCallStore.getState().call?.notificationEventId).toBe("$recall");

    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce([]);
    await useRtcCallStore
      .getState()
      .refreshDirectRoomCall("client-1", "!dm:example.com", { fromMembershipChange: true });

    expect(bridgeMocks.getRoomVoiceParticipants).toHaveBeenCalledTimes(1);
    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.stopCallSounds).toHaveBeenCalled();
  });

  it("ignores a stale in-flight membership-change refresh started before a newer notification", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    let resolveStaleParticipants!: (value: unknown[]) => void;
    bridgeMocks.getRoomVoiceParticipants.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStaleParticipants = resolve;
        }),
    );

    const staleRefresh = useRtcCallStore
      .getState()
      .refreshDirectRoomCall("client-1", "!dm:example.com", { fromMembershipChange: true });
    await flushPromises();

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$new-call", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();
    expect(useRtcCallStore.getState().call?.notificationEventId).toBe("$new-call");

    resolveStaleParticipants([]);
    await staleRefresh;

    expect(useRtcCallStore.getState().call?.notificationEventId).toBe("$new-call");
  });

  it("aborts an in-flight incoming notification if caller membership clears before presentation finishes", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    let resolveProfile!: (value: unknown) => void;
    bridgeMocks.getUserProfile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProfile = resolve;
        }),
    );

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$cancelled", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();

    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce([]);
    await useRtcCallStore
      .getState()
      .refreshDirectRoomCall("client-1", "!dm:example.com", { fromMembershipChange: true });

    resolveProfile({
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
    });
    await flushPromises();

    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.startIncomingRingtone).not.toHaveBeenCalled();
  });

  it("aborts an in-flight incoming notification if a decline arrives before presentation finishes", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    let resolveProfile!: (value: unknown) => void;
    bridgeMocks.getUserProfile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProfile = resolve;
        }),
    );

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$declined-early", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();

    useRtcCallStore.getState().applyDeclined("$declined-early");

    resolveProfile({
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
    });
    await flushPromises();

    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.startIncomingRingtone).not.toHaveBeenCalled();
  });

  it("does not preempt an in-flight video notification with a membership voice alert", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    let resolveProfile!: (value: unknown) => void;
    bridgeMocks.getUserProfile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProfile = resolve;
        }),
    );

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$video-call", "@alice:example.com", 60_000, "rtc", "Video");
    await flushPromises();

    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce(aliceVoiceParticipants);
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    expect(useRtcCallStore.getState().call).toBeNull();
    expect(bridgeMocks.notifyIncomingCall).not.toHaveBeenCalled();

    resolveProfile({
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
    });
    await flushPromises();

    expect(useRtcCallStore.getState().call).toMatchObject({
      notificationEventId: "$video-call",
      callIntent: "Video",
      callerMembershipSeen: true,
    });
    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledWith(
      expect.objectContaining({ body: "Video call" }),
    );
  });

  it("does not leave a ghost membership ring when a caller joins and cancels while applyIncoming is in flight", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    let resolveIncomingProfile!: (value: unknown) => void;
    bridgeMocks.getUserProfile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveIncomingProfile = resolve;
        }),
    );

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$ghost", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();

    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce(aliceVoiceParticipants);
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");

    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce([]);
    await useRtcCallStore
      .getState()
      .refreshDirectRoomCall("client-1", "!dm:example.com", { fromMembershipChange: true });

    resolveIncomingProfile({
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
    });
    await flushPromises();

    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.startIncomingRingtone).not.toHaveBeenCalled();
  });

  it("aborts standalone membership discovery if clearRoomCall runs during presentation lookup", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce(aliceVoiceParticipants);
    let resolveProfile!: (value: unknown) => void;
    bridgeMocks.getUserProfile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProfile = resolve;
        }),
    );

    const refreshPromise = useRtcCallStore
      .getState()
      .refreshDirectRoomCall("client-1", "!dm:example.com");
    await flushPromises();

    useRtcCallStore.getState().clearRoomCall("!dm:example.com");

    resolveProfile({
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
    });
    await refreshPromise;

    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.startIncomingRingtone).not.toHaveBeenCalled();
  });

  it("does not allow a pre-reset in-flight notification to collide with post-reset epochs", async () => {
    bridgeMocks.getRoom.mockResolvedValue(roomSummary());
    let resolvePreReset!: (value: unknown) => void;
    let resolvePostReset!: (value: unknown) => void;
    bridgeMocks.getUserProfile
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePreReset = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePostReset = resolve;
          }),
      );

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$pre-reset", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();

    useRtcCallStore.getState().reset();
    profileCache.reset();

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$post-reset", "@alice:example.com", 60_000, "rtc", "Audio");
    await flushPromises();

    resolvePreReset({
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
    });
    await flushPromises();
    expect(useRtcCallStore.getState().call).toBeNull();

    resolvePostReset({
      user_id: "@alice:example.com",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
    });
    await flushPromises();
    expect(useRtcCallStore.getState().call?.notificationEventId).toBe("$post-reset");
  });

  it("does not delay incoming call ringing beyond 1.5s when a federated profile lookup stalls and local member info exists", async () => {
    vi.useFakeTimers();
    useRoomStore.setState({ rooms: [roomSummary()] });
    bridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@alice:unreachable.example",
        display_name: "Alice Member",
        avatar_url: "mxc://unreachable.example/member-avatar",
        role: "Member",
        presence: "Unknown",
      },
    ]);
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      client_id: "client-1",
      room_id: "!dm:example.com",
      is_direct: true,
      direct_target_user_ids: ["@alice:unreachable.example"],
      joined_member_user_ids: ["@alice:unreachable.example", "@me:example.com"],
      eligible: true,
      ineligible_reason: null,
    });
    bridgeMocks.getUserProfile.mockImplementationOnce(() => new Promise(() => {}));

    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$stalled", "@alice:unreachable.example", 60_000, "rtc", "Audio");
    await flushPromises();
    expect(useRtcCallStore.getState().call).toBeNull();

    await vi.advanceTimersByTimeAsync(1_500);
    await flushPromises();

    expect(useRtcCallStore.getState().call).toMatchObject({
      notificationEventId: "$stalled",
      callerDisplayName: "Alice Member",
      callerAvatarUrl: "mxc://unreachable.example/member-avatar",
    });
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent refreshDirectRoomCall bursts per room into single-flight plus one trailing rerun", async () => {
    let resolveFirstEligibility!: (value: unknown) => void;
    let resolveSecondEligibility!: (value: unknown) => void;
    const ineligible = {
      client_id: "client-1",
      room_id: "!dm:example.com",
      is_direct: false,
      direct_target_user_ids: [],
      joined_member_user_ids: [],
      eligible: false,
      ineligible_reason: "not_direct",
    };
    bridgeMocks.getDirectCallEligibility
      .mockReset()
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirstEligibility = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { resolveSecondEligibility = resolve; }));

    const calls = [
      useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com"),
      useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com"),
      useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com"),
      useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com"),
    ];

    expect(bridgeMocks.getDirectCallEligibility).toHaveBeenCalledTimes(1);

    resolveFirstEligibility(ineligible);
    await flushPromises();
    expect(bridgeMocks.getDirectCallEligibility).toHaveBeenCalledTimes(2);

    resolveSecondEligibility(ineligible);
    await Promise.all(calls);
    expect(bridgeMocks.getDirectCallEligibility).toHaveBeenCalledTimes(2);
  });
});
