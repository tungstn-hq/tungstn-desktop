// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomSummary } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useVoiceStore } from "./voice-store";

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

function voiceParticipant(userId: string) {
  return {
    user_id: userId,
    device_id: "DEVICE",
    member_id: "member-1",
    participant_identity_hints: [userId],
  };
}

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
import { profileCache } from "@/features/profile";

const room = {
  client_id: "client-1",
  room_id: "!dm:example.com",
  display_name: "Alice",
  is_direct: true,
  room_type: "Default",
  membership: "Joined",
  member_count: 2,
} as RoomSummary;

async function flushPromises(iterations = 24): Promise<void> {
  for (let i = 0; i < iterations; i += 1) {
    await Promise.resolve();
  }
}

describe("rtc-call-store membership-only rejects", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetRtcCallStoreForTests();
    profileCache.reset();
    useRoomStore.setState({ rooms: [], activeRoomId: null });
    useSpaceStore.setState({ spaces: [] });
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });
    bridgeMocks.getRoom.mockResolvedValue(room);
    bridgeMocks.getRoomMembers.mockResolvedValue([]);
    bridgeMocks.getUserProfile.mockResolvedValue(null);
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      eligible: true,
      direct_target_user_ids: ["@alice:example.com"],
    });
  });

  it("does not re-ring the same membership-discovered call after a local reject", async () => {
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@alice:example.com"),
    ]);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    await useRtcCallStore.getState().rejectCall();
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");

    expect(bridgeMocks.sendRtcCallDecline).not.toHaveBeenCalled();
    expect(useRtcCallStore.getState().call).toBeNull();
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.notifyIncomingCall).toHaveBeenCalledTimes(1);
  });

  it("allows membership-only calls again after the participant leaves", async () => {
    bridgeMocks.getRoomVoiceParticipants
      .mockResolvedValueOnce([voiceParticipant("@alice:example.com")])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([voiceParticipant("@alice:example.com")]);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    await useRtcCallStore.getState().rejectCall();
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");

    expect(useRtcCallStore.getState().call).toMatchObject({
      callerId: "@alice:example.com",
      notificationEventId: null,
    });
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(2);
  });

  it("lets a real MatrixRTC notification override a rejected membership-only call", async () => {
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      voiceParticipant("@alice:example.com"),
    ]);

    await useRtcCallStore.getState().refreshDirectRoomCall("client-1", "!dm:example.com");
    await useRtcCallStore.getState().rejectCall();
    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$notif", "@alice:example.com", 60_000);
    await flushPromises();

    expect(useRtcCallStore.getState().call).toMatchObject({
      callerId: "@alice:example.com",
      notificationEventId: "$notif",
    });
    expect(soundMocks.startIncomingRingtone).toHaveBeenCalledTimes(2);
  });

  it("upgrades a legacy call notify event to the rtc notification id", async () => {
    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$legacy", "@alice:example.com", 60_000, "legacy");
    await flushPromises();
    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$rtc", "@alice:example.com", 60_000, "rtc");
    await flushPromises();

    expect(useRtcCallStore.getState().call).toMatchObject({
      notificationEventId: "$rtc",
      notificationKind: "rtc",
    });
  });

  it("does not let a legacy call notify event replace an rtc notification id", async () => {
    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$rtc", "@alice:example.com", 60_000, "rtc");
    await flushPromises();
    useRtcCallStore
      .getState()
      .applyIncoming("client-1", "!dm:example.com", "$legacy", "@alice:example.com", 60_000, "legacy");
    await flushPromises();

    expect(useRtcCallStore.getState().call).toMatchObject({
      notificationEventId: "$rtc",
      notificationKind: "rtc",
    });
  });
});
