// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoipMediaParticipant } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import {
  bridgeMocks,
  callSoundMocks,
  nativeJoinResult,
  notificationSoundMocks,
  roomSummary,
  setupVoiceStoreTest,
} from "./voice-store-test-helpers";
import { useVoiceStore } from "./voice-store";

function remote(identity: string, id = `sid-${identity}`): VoipMediaParticipant {
  return {
    id,
    identity,
    name: identity,
    local: false,
    state: "active",
    speaking: false,
    connection_quality: "excellent",
    encrypted: false,
    publications: [],
  };
}

describe("voice-store remote participant join cue", () => {
  setupVoiceStoreTest();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-29T10:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("plays voice-chat-join for 0->1, 1->2, and simultaneous swap joins after initial grace window", async () => {
    const result = nativeJoinResult();
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    notificationSoundMocks.playCommonSoundEvent.mockClear();

    // Advance past the 1500ms initial settle grace window.
    vi.advanceTimersByTime(2_000);

    // 0 -> 1 (Alice joins)
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      participants: [...result.media.participants, remote("@alice:example.org:DEV1")],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenCalledTimes(1);
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenLastCalledWith("voice-chat-join");

    // 1 -> 2 (Bob joins)
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 3,
      participants: [
        ...result.media.participants,
        remote("@alice:example.org:DEV1"),
        remote("@bob:example.org:DEV1"),
      ],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenCalledTimes(2);

    // Simultaneous swap (Bob leaves, Carol joins -> count stays 2)
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 4,
      participants: [
        ...result.media.participants,
        remote("@alice:example.org:DEV1"),
        remote("@carol:example.org:DEV1"),
      ],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenCalledTimes(3);

    // Remote leave (Carol leaves -> count 2 -> 1): must NOT play join chime
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 5,
      participants: [...result.media.participants, remote("@alice:example.org:DEV1")],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenCalledTimes(3);
  });

  it("stops outgoing dial tone BEFORE playing voice-chat-join when callee answers 0->1", async () => {
    const order: string[] = [];
    callSoundMocks.stopOutgoingDialTone.mockImplementation(() => {
      order.push("stopOutgoingDialTone");
    });
    notificationSoundMocks.playCommonSoundEvent.mockImplementation((...args: unknown[]) => {
      order.push(`play:${String(args[0])}`);
      return Promise.resolve(undefined);
    });

    useRoomStore.setState({
      rooms: [
        roomSummary({
          room_id: "!voice:example.org",
          display_name: "Alice",
          room_type: "Default",
          is_direct: true,
          member_count: 2,
        }),
      ],
    });
    bridgeMocks.getDirectCallEligibility.mockResolvedValue({
      client_id: "client-1",
      room_id: "!voice:example.org",
      is_direct: true,
      direct_target_user_ids: ["@alice:example.org"],
      joined_member_user_ids: ["@alice:example.org", "@me:example.org"],
      eligible: true,
      ineligible_reason: null,
    });

    const result = nativeJoinResult();
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    order.length = 0;

    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      participants: [...result.media.participants, remote("@alice:example.org:DEV1")],
    });

    expect(order).toEqual(["stopOutgoingDialTone", "play:voice-chat-join"]);
  });

  it("suppresses remote join chime during initial grace window, reconnecting->joined, multi-SFU alias swap, and deafened state", async () => {
    const result = nativeJoinResult();
    result.media.participants.push(remote("opaque-sfu-id-1", "sid-1"));
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        device_id: "DEV1",
        member_id: "m1",
        participant_identity_hints: ["opaque-sfu-id-1", "@alice:example.org:DEV1"],
      },
    ]);
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    // Local connected chime fires once on joinRoom.
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenCalledTimes(1);
    notificationSoundMocks.playCommonSoundEvent.mockClear();

    // Within 1500ms settle grace window (e.g. secondary SFU catch-up): suppressed.
    vi.advanceTimersByTime(500);
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      participants: [...result.media.participants, remote("@bob:example.org:DEV1")],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();

    // Advance past grace window.
    vi.advanceTimersByTime(2_000);

    // Multi-SFU alias swap for existing Alice ("opaque-sfu-id-1" -> "@alice:example.org:DEV1"): suppressed.
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 3,
      participants: [
        result.media.participants[0]!,
        remote("@alice:example.org:DEV1", "sid-2"),
        remote("@bob:example.org:DEV1"),
      ],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();

    // LiveKit reconnecting -> joined transition: suppressed.
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 4,
      lifecycle: "reconnecting",
      participants: [
        result.media.participants[0]!,
        remote("@alice:example.org:DEV1", "sid-2"),
      ],
    });
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 5,
      lifecycle: "joined",
      participants: [
        result.media.participants[0]!,
        remote("@alice:example.org:DEV1", "sid-2"),
        remote("@carol:example.org:DEV1"),
      ],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();

    // Deafened state: suppressed.
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 6,
      audio: { ...result.media.audio, deafened: true },
      participants: [
        result.media.participants[0]!,
        remote("@alice:example.org:DEV1", "sid-2"),
        remote("@carol:example.org:DEV1"),
        remote("@dave:example.org:DEV1"),
      ],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();
  });

  it("suppresses reverse multi-SFU alias swaps (Matrix ID -> opaque SFU ID) both cached and lazily resolved, while chiming for genuinely new opaque joins", async () => {
    const result = nativeJoinResult();
    result.media.participants.push(remote("@alice:example.org:DEV1", "sid-alice-1"));
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        device_id: "DEV1",
        member_id: "m1",
        participant_identity_hints: ["opaque-sfu-1", "@alice:example.org:DEV1"],
      },
    ]);
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    notificationSoundMocks.playCommonSoundEvent.mockClear();
    vi.advanceTimersByTime(2_000);

    // Reverse alias swap using a hint already known from joinRoom: suppressed synchronously.
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      participants: [
        result.media.participants[0]!,
        remote("opaque-sfu-1", "sid-alice-2"),
      ],
    });
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();

    // Reverse alias swap to a brand-new opaque hint learned only after refresh: still suppressed.
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        device_id: "DEV1",
        member_id: "m1",
        participant_identity_hints: ["opaque-sfu-1", "opaque-sfu-2", "@alice:example.org:DEV1"],
      },
    ]);
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 3,
      participants: [
        result.media.participants[0]!,
        remote("opaque-sfu-2", "sid-alice-3"),
      ],
    });
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();

    // Genuinely new remote participant joining via opaque SFU ID -> chimes once membership resolves.
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        device_id: "DEV1",
        member_id: "m1",
        participant_identity_hints: ["opaque-sfu-1", "opaque-sfu-2", "@alice:example.org:DEV1"],
      },
      {
        user_id: "@bob:example.org",
        device_id: "DEV2",
        member_id: "m2",
        participant_identity_hints: ["opaque-bob-1", "@bob:example.org:DEV2"],
      },
    ]);
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 4,
      participants: [
        result.media.participants[0]!,
        remote("opaque-sfu-2", "sid-alice-3"),
        remote("opaque-bob-1", "sid-bob-1"),
      ],
    });
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenCalledTimes(1);
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenLastCalledWith("voice-chat-join");
  });

  it("retains pending unresolved opaque joins across lagging membership fetches and clears stale pending entries on reconnecting->joined", async () => {
    const result = nativeJoinResult();
    result.media.participants.push(remote("@alice:example.org:DEV1", "sid-alice-1"));
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        device_id: "DEV1",
        member_id: "m1",
        participant_identity_hints: ["@alice:example.org:DEV1"],
      },
    ]);
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    notificationSoundMocks.playCommonSoundEvent.mockClear();
    vi.advanceTimersByTime(2_000);

    // Bob joins via opaque SFU ID before Matrix /sync delivers Bob's membership.
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      participants: [
        result.media.participants[0]!,
        remote("@alice:example.org:DEV1", "sid-alice-1"),
        remote("opaque-bob-99", "sid-bob-99"),
      ],
    });
    // First membership fetch returns only Alice (lagging /sync).
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();

    // Matrix /sync delivers Bob's membership 100ms later -> chime plays once.
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValue([
      {
        user_id: "@alice:example.org",
        device_id: "DEV1",
        member_id: "m1",
        participant_identity_hints: ["@alice:example.org:DEV1"],
      },
      {
        user_id: "@bob:example.org",
        device_id: "DEV2",
        member_id: "m2",
        participant_identity_hints: ["opaque-bob-99", "@bob:example.org:DEV2"],
      },
    ]);
    useVoiceStore.getState().applyRoomVoiceParticipantsChanged("client-1", "!voice:example.org");
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenCalledTimes(1);
    notificationSoundMocks.playCommonSoundEvent.mockClear();

    // Now simulate an unresolved opaque identity queued right before reconnecting->joined with @carol.
    let resolvePreReconnect!: (value: unknown[]) => void;
    bridgeMocks.getRoomVoiceParticipants.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolvePreReconnect = resolve;
      }),
    );
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 3,
      participants: [
        result.media.participants[0]!,
        remote("@alice:example.org:DEV1", "sid-alice-1"),
        remote("opaque-reconn", "sid-reconn"),
      ],
    });
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 4,
      lifecycle: "reconnecting",
      participants: [
        result.media.participants[0]!,
        remote("@alice:example.org:DEV1", "sid-alice-1"),
      ],
    });
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 5,
      lifecycle: "joined",
      participants: [
        result.media.participants[0]!,
        remote("@alice:example.org:DEV1", "sid-alice-1"),
        remote("@carol:example.org:DEV1", "sid-carol-1"),
      ],
    });
    resolvePreReconnect([
      {
        user_id: "@alice:example.org",
        device_id: "DEV1",
        member_id: "m1",
        participant_identity_hints: ["@alice:example.org:DEV1", "opaque-reconn"],
      },
    ]);
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();
  });
});
