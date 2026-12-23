// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import type { VoipMediaParticipant } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { wasRoomRecentlyLeft } from "../calls/call-lifecycle";
import {
  bridgeMocks,
  callSoundMocks,
  nativeJoinResult,
  roomSummary,
  setupVoiceStoreTest,
  settleAsyncWork,
} from "./voice-store-test-helpers";
import { useVoiceStore } from "./voice-store";

const remoteParticipant: VoipMediaParticipant = {
  id: "remote-participant",
  identity: "@alice:example.org:DEVICE",
  name: "Alice",
  local: false,
  state: "active",
  speaking: false,
  connection_quality: "excellent",
  encrypted: false,
  publications: [],
};

function mockDirectRoom(roomId = "!voice:example.org"): void {
  useRoomStore.setState({
    rooms: [
      roomSummary({
        room_id: roomId,
        display_name: "Alice",
        room_type: "Default",
        is_direct: true,
        member_count: 2,
      }),
    ],
  });
  bridgeMocks.getDirectCallEligibility.mockResolvedValue({
    client_id: "client-1",
    room_id: roomId,
    is_direct: true,
    direct_target_user_ids: ["@alice:example.org"],
    joined_member_user_ids: ["@alice:example.org", "@me:example.org"],
    eligible: true,
    ineligible_reason: null,
  });
}

describe("voice-store direct calls", () => {
  setupVoiceStoreTest();

  it("rings a fresh direct session using the native join result", async () => {
    mockDirectRoom();
    bridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        display_name: "Alice",
        avatar_url: "mxc://example.org/alice",
        role: "Member",
        presence: "Unknown",
      },
    ]);
    bridgeMocks.getUserProfile.mockResolvedValue({
      user_id: "@alice:example.org",
      display_name: "Alice A.",
      avatar_url: "mxc://example.org/alice-profile",
    });
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    await settleAsyncWork();

    expect(bridgeMocks.sendRtcCallNotification).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      "@alice:example.org",
      "Audio",
      "$member:example.org",
      30_000,
    );
    expect(callSoundMocks.startOutgoingDialTone).toHaveBeenCalledOnce();
    expect(useVoiceStore.getState().outgoingCall).toMatchObject({
      directTargetUserId: "@alice:example.org",
      targetDisplayName: "Alice A.",
      targetAvatarUrl: "mxc://example.org/alice-profile",
    });
  });

  it("clears the outgoing direct ring on leave without declining our own notification", async () => {
    mockDirectRoom();
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    await settleAsyncWork();

    await useVoiceStore.getState().leaveCall();

    expect(bridgeMocks.sendRtcCallDecline).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().outgoingCall).toBeNull();
  });

  it("stops ringing when a remote participant appears in a native snapshot", async () => {
    mockDirectRoom();
    const result = nativeJoinResult();
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    await settleAsyncWork();

    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      participants: [...result.media.participants, remoteParticipant],
    });

    expect(useVoiceStore.getState().outgoingCall).toBeNull();
  });

  it("does not ring for public rooms or an already occupied direct room", async () => {
    useRoomStore.setState({
      rooms: [roomSummary({ is_direct: false, member_count: 24 })],
    });
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    expect(bridgeMocks.sendRtcCallNotification).not.toHaveBeenCalled();

    await useVoiceStore.getState().leaveCall();
    mockDirectRoom();
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        device_id: "DEVICE",
        member_id: "member-1",
        participant_identity_hints: ["@alice:example.org"],
      },
    ]);
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    expect(bridgeMocks.sendRtcCallNotification).not.toHaveBeenCalled();
  });

  it("auto-leaves a direct call after its last remote participant leaves", async () => {
    const roomId = "!dm:example.org";
    mockDirectRoom(roomId);
    const result = nativeJoinResult(roomId);
    result.media.participants.push(remoteParticipant);
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);
    await useVoiceStore.getState().joinRoom("client-1", roomId);

    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      participants: result.media.participants.filter(
        (participant) => participant.local,
      ),
    });
    await settleAsyncWork();

    expect(bridgeMocks.leaveCall).toHaveBeenCalledWith("session-1");
    expect(useVoiceStore.getState().joinState.status).toBe("uninitialized");
  });

  it("keeps a public room alive when its last remote participant leaves", async () => {
    useRoomStore.setState({
      rooms: [roomSummary({ is_direct: false, member_count: 12 })],
    });
    const result = nativeJoinResult();
    result.media.participants.push(remoteParticipant);
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      participants: result.media.participants.filter(
        (participant) => participant.local,
      ),
    });
    await settleAsyncWork();

    expect(bridgeMocks.leaveCall).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().joinState.status).toBe("success");
  });

  it("marks a native call as recently left", async () => {
    const roomId = "!dm:example.org";
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult(roomId));
    await useVoiceStore.getState().joinRoom("client-1", roomId);
    expect(wasRoomRecentlyLeft(roomId)).toBe(false);

    await useVoiceStore.getState().leaveCall();

    expect(wasRoomRecentlyLeft(roomId)).toBe(true);
  });
});
