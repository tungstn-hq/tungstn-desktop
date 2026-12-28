// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import {
  bridgeMocks,
  nativeJoinResult,
  notificationSoundMocks,
  setupVoiceStoreTest,
} from "./voice-store-test-helpers";
import { useVoiceStore } from "./voice-store";
import { useNativeMediaRuntimeStore } from "./native-media-runtime-store";
import { useRemoteParticipantAudioPreferenceStore } from "./remote-participant-audio-preferences";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

describe("voice-store native sessions", () => {
  setupVoiceStoreTest();

  it("commits the Rust-owned room snapshot without renderer credentials", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      {
        input_device_id: null,
        output_device_id: null,
        processing: {
          echo_cancellation: true,
          noise_suppression: true,
          automatic_gain_control: true,
        },
        microphone_muted: false,
        deafened: false,
      },
      true,
      expect.any(Number),
    );
    expect(notificationSoundMocks.playCommonSoundEvent).toHaveBeenCalledWith(
      "voice-chat-join",
    );
    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.sessionId).toBe("session-1");
      expect(state.data.liveKitServerUrl).toBe("wss://livekit.example.org");
      expect(state.data.nativeMedia?.lifecycle).toBe("joined");
      expect(state.data.participants).toEqual(["@me:example.org:DEVICE"]);
      expect(state.data.microphoneState).toBe("ready");
    }
    expect(useNativeMediaRuntimeStore.getState().screenShare).toEqual({
      session_id: "session-1",
      generation: 1,
      revision: 1,
      runtime: null,
    });
  });

  it("stores native connection telemetry without replacing join state", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    bridgeMocks.getRoomVoiceConnectionStats.mockResolvedValue({
      session_id: "session-1",
      latency_ms: 37,
      packet_loss_percent: 0.5,
    });
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    const joinStateBefore = useVoiceStore.getState().joinState;

    await useVoiceStore.getState().refreshVoiceConnectionStats();

    expect(bridgeMocks.getRoomVoiceConnectionStats).toHaveBeenCalledWith(
      "session-1",
    );
    expect(useVoiceStore.getState().voiceConnectionStats).toEqual({
      sessionId: "session-1",
      latencyMs: 37,
      packetLossPercent: 0.5,
    });
    expect(useVoiceStore.getState().joinState).toBe(joinStateBefore);

    await useVoiceStore.getState().leaveCall();
    expect(useVoiceStore.getState().voiceConnectionStats).toBeNull();
  });

  it("cleans a native session returned after the join was cancelled", async () => {
    const result = deferred<ReturnType<typeof nativeJoinResult>>();
    bridgeMocks.joinRoomVoice.mockReturnValue(result.promise);

    const join = useVoiceStore
      .getState()
      .joinRoom("client-1", "!voice:example.org");
    await vi.waitFor(() => {
      expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledOnce();
    });
    await useVoiceStore.getState().cancelJoin();
    result.resolve(nativeJoinResult("!voice:example.org", "session-late"));
    await join;

    expect(bridgeMocks.leaveCall).toHaveBeenCalledWith("session-late");
    expect(useVoiceStore.getState().joinState).toEqual({
      status: "uninitialized",
    });
  });

  it("dismisses a failed join without needing a native session", async () => {
    bridgeMocks.joinRoomVoice.mockRejectedValueOnce(
      new Error("Voice server unavailable"),
    );

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    expect(useVoiceStore.getState().joinState).toMatchObject({
      status: "failure",
      error: "Voice server unavailable",
    });

    await useVoiceStore.getState().leaveCall();

    expect(useVoiceStore.getState().joinState).toEqual({
      status: "uninitialized",
    });
    expect(bridgeMocks.leaveCall).not.toHaveBeenCalled();
    expect(notificationSoundMocks.playCommonSoundEvent).not.toHaveBeenCalled();
  });

  it("reconciles push-to-talk changes throughout an in-flight native join", async () => {
    const result = deferred<ReturnType<typeof nativeJoinResult>>();
    const participants = deferred<[]>();
    bridgeMocks.joinRoomVoice.mockReturnValue(result.promise);
    bridgeMocks.getRoomVoiceParticipants.mockReturnValue(participants.promise);
    await useVoiceStore.getState().setPushToTalkConfigured(true);

    const join = useVoiceStore
      .getState()
      .joinRoom("client-1", "!voice:example.org");
    await vi.waitFor(() => {
      expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledOnce();
    });
    const initialRevision = bridgeMocks.joinRoomVoice.mock.calls[0]?.[4] as number;
    expect(bridgeMocks.joinRoomVoice.mock.calls[0]?.[3]).toBe(false);

    await useVoiceStore.getState().setPushToTalkActive(true);
    result.resolve(nativeJoinResult());
    await vi.waitFor(() => {
      expect(
        bridgeMocks.setRoomVoiceMicrophoneTransmissionEnabled,
      ).toHaveBeenCalledWith("session-1", true, initialRevision + 1);
    });
    await useVoiceStore.getState().setPushToTalkActive(false);
    participants.resolve([]);
    await join;

    expect(
      bridgeMocks.setRoomVoiceMicrophoneTransmissionEnabled.mock.calls,
    ).toEqual([
      ["session-1", true, initialRevision + 1],
      ["session-1", false, initialRevision + 2],
    ]);
  });

  it("does not revive a session that ended before its join response arrived", async () => {
    const result = deferred<ReturnType<typeof nativeJoinResult>>();
    bridgeMocks.joinRoomVoice.mockReturnValue(result.promise);
    const join = useVoiceStore
      .getState()
      .joinRoom("client-1", "!voice:example.org");
    await vi.waitFor(() => {
      expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledOnce();
    });

    useVoiceStore.getState().applySessionEnded("session-1");
    result.resolve(nativeJoinResult());
    await join;

    expect(useVoiceStore.getState().joinState).toMatchObject({
      status: "failure",
      error: "Voice session ended while joining",
    });
    expect(notificationSoundMocks.playCommonSoundEvent)
      .not.toHaveBeenCalledWith("voice-chat-join");
    expect(bridgeMocks.leaveCall).toHaveBeenCalledWith("session-1");
  });

  it("does not commit a session that ended while participant loading was pending", async () => {
    const participants = deferred<[]>();
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    bridgeMocks.getRoomVoiceParticipants.mockReturnValue(participants.promise);
    const join = useVoiceStore
      .getState()
      .joinRoom("client-1", "!voice:example.org");
    await vi.waitFor(() => {
      expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledOnce();
    });

    useVoiceStore.getState().applySessionEnded("session-1");
    participants.resolve([]);
    await join;

    expect(useVoiceStore.getState().joinState).toMatchObject({
      status: "failure",
      error: "Voice session ended while joining",
    });
    expect(useNativeMediaRuntimeStore.getState().screenShare).toBeNull();
  });

  it("ignores another session ending during a new join", async () => {
    const result = deferred<ReturnType<typeof nativeJoinResult>>();
    bridgeMocks.joinRoomVoice.mockReturnValue(result.promise);
    const join = useVoiceStore
      .getState()
      .joinRoom("client-1", "!voice:example.org");
    await vi.waitFor(() => {
      expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledOnce();
    });

    useVoiceStore.getState().applySessionEnded("old-session");
    result.resolve(nativeJoinResult());
    await join;

    expect(useVoiceStore.getState().joinState.status).toBe("success");
    expect(bridgeMocks.leaveCall).not.toHaveBeenCalled();
  });

  it("keeps the latest room authoritative when an older command completes late", async () => {
    const roomA = deferred<ReturnType<typeof nativeJoinResult>>();
    bridgeMocks.joinRoomVoice.mockImplementation(async (_clientId, roomId) => {
      if (roomId === "!a:example.org") return roomA.promise;
      return nativeJoinResult(roomId, "session-b");
    });

    const joinA = useVoiceStore
      .getState()
      .joinRoom("client-1", "!a:example.org");
    await vi.waitFor(() => {
      expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledOnce();
    });
    await useVoiceStore.getState().joinRoom("client-1", "!b:example.org");
    roomA.resolve(nativeJoinResult("!a:example.org", "session-a"));
    await joinA;

    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.roomId).toBe("!b:example.org");
    }
    expect(bridgeMocks.leaveCall).toHaveBeenCalledWith("session-a");
  });

  it("rejects stale native snapshots by generation and revision", async () => {
    const result = nativeJoinResult();
    bridgeMocks.joinRoomVoice.mockResolvedValue(result);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 2,
      audio: { ...result.media.audio, microphone_muted: true },
    });
    useVoiceStore.getState().applyMediaSnapshot({
      ...result.media,
      revision: 1,
      audio: { ...result.media.audio, microphone_muted: false },
    });

    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.nativeMedia?.revision).toBe(2);
      expect(state.data.isMuted).toBe(true);
    }
  });

  it("leaves the Rust-owned room exactly once", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    await useVoiceStore.getState().leaveCall();

    expect(bridgeMocks.leaveCall).toHaveBeenCalledOnce();
    expect(bridgeMocks.leaveCall).toHaveBeenCalledWith("session-1");
    expect(useVoiceStore.getState().joinState).toEqual({
      status: "uninitialized",
    });
    expect(useNativeMediaRuntimeStore.getState().screenShare).toBeNull();
  });

  it("tracks e2ee errors and clears them when updated e2ee status recovers", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    useVoiceStore
      .getState()
      .applyE2eeError("session-1", "MatrixRTC key material is invalid");
    let state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.e2eeError).toBe("MatrixRTC key material is invalid");
    }

    await useVoiceStore.getState().applyE2eeStatus({
      client_id: "client-1",
      room_id: "!voice:example.org",
      session_id: "session-1",
      e2ee_required: true,
      enabled: true,
      has_setup: true,
      key_id: "key-2",
      key_index: 2,
      authority: null,
      verification_required: false,
      error_message: null,
    });
    state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.e2eeEnabled).toBe(true);
      expect(state.data.e2eeError).toBeNull();
    }
  });

  it("sends initial locally muted remote users on join and syncs live local mute toggles to native audio", async () => {
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@henk:matrix.org", true);
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      expect.any(Object),
      true,
      expect.any(Number),
      null,
      ["@henk:matrix.org"],
    );

    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@henk:matrix.org", false);
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@alice:example.org", true);

    expect(bridgeMocks.setRoomVoiceRemoteParticipantMuted).toHaveBeenCalledWith(
      "session-1",
      "@henk:matrix.org",
      false,
    );
    expect(bridgeMocks.setRoomVoiceRemoteParticipantMuted).toHaveBeenCalledWith(
      "session-1",
      "@alice:example.org",
      true,
    );
  });

  it("reconciles local mute preference changes made while joinRoomVoice and post-join reconciliation are in flight", async () => {
    const joinDeferred = deferred<ReturnType<typeof nativeJoinResult>>();
    const firstMuteDeferred = deferred<void>();
    bridgeMocks.joinRoomVoice.mockReturnValue(joinDeferred.promise);
    bridgeMocks.setRoomVoiceRemoteParticipantMuted
      .mockReturnValueOnce(firstMuteDeferred.promise)
      .mockResolvedValue(undefined);

    const join = useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    await vi.waitFor(() => {
      expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledOnce();
    });

    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@henk:matrix.org", true);
    joinDeferred.resolve(nativeJoinResult());

    await vi.waitFor(() => {
      expect(bridgeMocks.setRoomVoiceRemoteParticipantMuted).toHaveBeenCalledWith(
        "session-1",
        "@henk:matrix.org",
        true,
      );
    });

    // Mutate local mute preferences again while the post-join reconciliation IPC is still in flight.
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@henk:matrix.org", false);
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted("client-1", "@alice:example.org", true);
    firstMuteDeferred.resolve(undefined);
    await join;

    expect(bridgeMocks.setRoomVoiceRemoteParticipantMuted.mock.calls).toEqual([
      ["session-1", "@henk:matrix.org", true],
      ["session-1", "@henk:matrix.org", false],
      ["session-1", "@alice:example.org", true],
    ]);
  });

  it("serializes rapid live local mute toggles per participant and converges to the latest state", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    const firstToggle = deferred<void>();
    const secondToggle = deferred<void>();
    bridgeMocks.setRoomVoiceRemoteParticipantMuted
      .mockReturnValueOnce(firstToggle.promise)
      .mockReturnValueOnce(secondToggle.promise);

    const prefs = useRemoteParticipantAudioPreferenceStore.getState();
    prefs.setMuted("client-1", "@henk:matrix.org", true);
    prefs.setMuted("client-1", "@henk:matrix.org", false);
    prefs.setMuted("client-1", "@henk:matrix.org", true);
    prefs.setMuted("client-1", "@henk:matrix.org", false);

    // Only the first IPC call should be in flight while awaiting resolution.
    expect(bridgeMocks.setRoomVoiceRemoteParticipantMuted.mock.calls).toEqual([
      ["session-1", "@henk:matrix.org", true],
    ]);

    firstToggle.resolve(undefined);
    await vi.waitFor(() => {
      expect(bridgeMocks.setRoomVoiceRemoteParticipantMuted.mock.calls).toEqual([
        ["session-1", "@henk:matrix.org", true],
        ["session-1", "@henk:matrix.org", false],
      ]);
    });

    secondToggle.resolve(undefined);
  });

  it("sends initial muted capture-audio users on join and syncs live capture-audio mutes independently", async () => {
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setCaptureMuted("client-1", "@streamer:matrix.org", true);
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledWith(
      "client-1",
      "!voice:example.org",
      expect.any(Object),
      true,
      expect.any(Number),
      null,
      [],
      ["@streamer:matrix.org"],
    );

    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setCaptureMuted("client-1", "@streamer:matrix.org", false);
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setCaptureMuted("client-1", "@alice:example.org", true);

    expect(bridgeMocks.setRoomVoiceRemoteCaptureAudioMuted).toHaveBeenCalledWith(
      "session-1",
      "@streamer:matrix.org",
      false,
    );
    expect(bridgeMocks.setRoomVoiceRemoteCaptureAudioMuted).toHaveBeenCalledWith(
      "session-1",
      "@alice:example.org",
      true,
    );
    expect(bridgeMocks.setRoomVoiceRemoteParticipantMuted).not.toHaveBeenCalled();
  });

  it("reconciles capture-audio mute toggles made while joinRoomVoice is in flight", async () => {
    const joinDeferred = deferred<ReturnType<typeof nativeJoinResult>>();
    bridgeMocks.joinRoomVoice.mockReturnValue(joinDeferred.promise);
    bridgeMocks.setRoomVoiceRemoteCaptureAudioMuted.mockResolvedValue(undefined);

    const join = useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    await vi.waitFor(() => {
      expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledOnce();
    });

    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setCaptureMuted("client-1", "@alice:example.org", true);
    joinDeferred.resolve(nativeJoinResult());
    await join;

    expect(bridgeMocks.setRoomVoiceRemoteCaptureAudioMuted).toHaveBeenCalledWith(
      "session-1",
      "@alice:example.org",
      true,
    );
  });

  it("preserves an active native call when joining another room fails permission pre-check during focus resolution", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValueOnce(
      nativeJoinResult("!room-a:example.org", "session-a"),
    );
    await useVoiceStore.getState().joinRoom("client-1", "!room-a:example.org");
    bridgeMocks.joinRoomVoice.mockClear();

    bridgeMocks.resolveRoomVoiceFocus.mockRejectedValueOnce(
      new CoreCommandError({
        kind: "Other",
        code: "VoipJoinPermissionDenied",
        matrixErrorCode: null,
        httpStatusCode: null,
        message: "You do not have permission to join voice in this room",
      }),
    );

    await useVoiceStore.getState().joinRoom("client-1", "!room-b:example.org");

    expect(bridgeMocks.joinRoomVoice).not.toHaveBeenCalled();
    expect(bridgeMocks.leaveCall).not.toHaveBeenCalled();
    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.sessionId).toBe("session-a");
      expect(state.data.roomId).toBe("!room-a:example.org");
    }

    await useVoiceStore.getState().leaveCall();
    expect(bridgeMocks.leaveCall).toHaveBeenCalledWith("session-a");
  });

  it("restores an active native call if joinRoomVoice itself rejects with VoipJoinPermissionDenied", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValueOnce(
      nativeJoinResult("!room-a:example.org", "session-a"),
    );
    await useVoiceStore.getState().joinRoom("client-1", "!room-a:example.org");

    bridgeMocks.joinRoomVoice.mockRejectedValueOnce(
      new CoreCommandError({
        kind: "Other",
        code: "VoipJoinPermissionDenied",
        matrixErrorCode: null,
        httpStatusCode: null,
        message: "You do not have permission to join voice in this room",
      }),
    );

    await useVoiceStore.getState().joinRoom("client-1", "!room-b:example.org");

    expect(bridgeMocks.leaveCall).not.toHaveBeenCalled();
    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.sessionId).toBe("session-a");
      expect(state.data.roomId).toBe("!room-a:example.org");
    }

    await useVoiceStore.getState().leaveCall();
    expect(bridgeMocks.leaveCall).toHaveBeenCalledWith("session-a");
  });

  it("tracks watchedVideoStreamKeys, activePipStreamKey, and focusedUserId across native snapshots and clears them on leave/end/rejoin", async () => {
    const initialJoin = nativeJoinResult("!voice:example.org", "session-1");
    bridgeMocks.joinRoomVoice.mockResolvedValueOnce(initialJoin);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    const aliceIdentity = "@alice:example.org:ALICE";
    const bobIdentity = "@bob:example.org:BOB";
    const baseSnapshot = initialJoin.media;
    const remoteParticipant = (
      id: string,
      identity: string,
      name: string,
      trackId: string,
      source: "screen_share" | "camera",
      subscription: "unsubscribed" | "subscribed",
    ) => ({
      id,
      identity,
      name,
      local: false,
      state: "active" as const,
      speaking: false,
      connection_quality: "excellent" as const,
      encrypted: true,
      publications: [
        {
          id: trackId,
          name: source,
          kind: "video" as const,
          source,
          mime_type: "video/av1",
          muted: false,
          subscription,
          encrypted: true,
        },
      ],
    });

    // Publish remote camera (Bob) and screen share (Alice) as unsubscribed.
    useVoiceStore.getState().applyMediaSnapshot({
      ...baseSnapshot,
      revision: 2,
      participants: [
        ...baseSnapshot.participants,
        remoteParticipant(
          "remote-alice",
          aliceIdentity,
          "Alice",
          "TR_ALICE_SCREEN",
          "screen_share",
          "unsubscribed",
        ),
        remoteParticipant(
          "remote-bob",
          bobIdentity,
          "Bob",
          "TR_BOB_CAM",
          "camera",
          "unsubscribed",
        ),
      ],
    });

    const aliceKey = `!voice:example.org:${aliceIdentity}:TR_ALICE_SCREEN`;
    const bobKey = `!voice:example.org:${bobIdentity}:TR_BOB_CAM`;

    // Optimistic watch updates watchedVideoStreamKeys + activePipStreamKey.
    await useVoiceStore.getState().watchRemoteVideoTrack(bobIdentity, "TR_BOB_CAM");
    await useVoiceStore.getState().watchRemoteVideoTrack(aliceIdentity, "TR_ALICE_SCREEN");
    useVoiceStore.getState().setFocusedUserId("@alice:example.org");

    let state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([bobKey, aliceKey]);
      expect(state.data.activePipStreamKey).toBe(aliceKey);
      expect(state.data.focusedUserId).toBe("@alice:example.org");
    }

    // Stop watching Alice -> removes Alice, advances activePipStreamKey to Bob.
    await useVoiceStore
      .getState()
      .stopWatchingRemoteVideoTrack(aliceIdentity, "TR_ALICE_SCREEN");
    state = useVoiceStore.getState().joinState;
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([bobKey]);
      expect(state.data.activePipStreamKey).toBe(bobKey);
    }

    // A stale snapshot arriving before Rust finishes unsubscribing Alice must NOT re-add Alice.
    useVoiceStore.getState().applyMediaSnapshot({
      ...baseSnapshot,
      revision: 3,
      participants: [
        ...baseSnapshot.participants,
        remoteParticipant(
          "remote-alice",
          aliceIdentity,
          "Alice",
          "TR_ALICE_SCREEN",
          "screen_share",
          "subscribed",
        ),
        remoteParticipant(
          "remote-bob",
          bobIdentity,
          "Bob",
          "TR_BOB_CAM",
          "camera",
          "subscribed",
        ),
      ],
    });
    state = useVoiceStore.getState().joinState;
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([bobKey]);
      expect(state.data.activePipStreamKey).toBe(bobKey);
    }

    // Once Bob stops sharing, reconciliation prunes Bob and clears activePipStreamKey.
    useVoiceStore.getState().applyMediaSnapshot({
      ...baseSnapshot,
      revision: 4,
      participants: [...baseSnapshot.participants],
    });
    state = useVoiceStore.getState().joinState;
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([]);
      expect(state.data.activePipStreamKey).toBeNull();
    }

    // Subscribed remote publication in snapshot (e.g. 1:1 DM auto-subscribe) is reconciled as watched.
    useVoiceStore.getState().applyMediaSnapshot({
      ...baseSnapshot,
      revision: 5,
      participants: [
        ...baseSnapshot.participants,
        remoteParticipant(
          "remote-alice",
          aliceIdentity,
          "Alice",
          "TR_ALICE_SCREEN",
          "screen_share",
          "subscribed",
        ),
      ],
    });
    state = useVoiceStore.getState().joinState;
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([aliceKey]);
      expect(state.data.activePipStreamKey).toBe(aliceKey);
    }

    // applySessionEnded clears session & watched state.
    useVoiceStore.getState().applySessionEnded("session-1");
    expect(useVoiceStore.getState().joinState).toEqual({ status: "uninitialized" });

    // Joining a new room starts with clean watched & focus state.
    bridgeMocks.joinRoomVoice.mockResolvedValueOnce(
      nativeJoinResult("!voice-2:example.org", "session-2"),
    );
    await useVoiceStore.getState().joinRoom("client-1", "!voice-2:example.org");
    state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([]);
      expect(state.data.activePipStreamKey).toBeNull();
      expect(state.data.focusedUserId).toBeNull();
    }
  });

  it("rolls back optimistic watched state if watchRemoteVideoTrack IPC rejects", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValueOnce(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    bridgeMocks.setRoomVoiceRemoteVideoWatched.mockRejectedValueOnce(
      new Error("unencrypted track rejected"),
    );

    await expect(
      useVoiceStore
        .getState()
        .watchRemoteVideoTrack("@alice:example.org:ALICE", "TR_UNENC"),
    ).rejects.toThrow("unencrypted track rejected");

    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([]);
      expect(state.data.activePipStreamKey).toBeNull();
    }
  });

  it("rolls back watchedVideoStreamKeys, activePipStreamKey, and suppression if stopWatchingRemoteVideoTrack IPC rejects", async () => {
    const initialJoin = nativeJoinResult("!voice:example.org", "session-1");
    bridgeMocks.joinRoomVoice.mockResolvedValueOnce(initialJoin);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    const aliceIdentity = "@alice:example.org:ALICE";
    const aliceKey = `!voice:example.org:${aliceIdentity}:TR_ALICE_SCREEN`;
    const baseSnapshot = initialJoin.media;

    useVoiceStore.getState().applyMediaSnapshot({
      ...baseSnapshot,
      revision: 2,
      participants: [
        ...baseSnapshot.participants,
        {
          id: "remote-alice",
          identity: aliceIdentity,
          name: "Alice",
          local: false,
          state: "active",
          speaking: false,
          connection_quality: "excellent",
          encrypted: true,
          publications: [
            {
              id: "TR_ALICE_SCREEN",
              name: "screen_share",
              kind: "video",
              source: "screen_share",
              mime_type: "video/av1",
              muted: false,
              subscription: "subscribed",
              encrypted: true,
            },
          ],
        },
      ],
    });

    bridgeMocks.setRoomVoiceRemoteVideoWatched.mockRejectedValueOnce(
      new Error("ipc unwatch failed"),
    );

    await expect(
      useVoiceStore
        .getState()
        .stopWatchingRemoteVideoTrack(aliceIdentity, "TR_ALICE_SCREEN"),
    ).rejects.toThrow("ipc unwatch failed");

    // Must immediately restore watched/PiP state so no ghost audio can exist without UI controls.
    let state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([aliceKey]);
      expect(state.data.activePipStreamKey).toBe(aliceKey);
    }

    // Subsequent snapshot must NOT be suppressed from reconciling the still-subscribed track.
    useVoiceStore.getState().applyMediaSnapshot({
      ...baseSnapshot,
      revision: 3,
      participants: [
        ...baseSnapshot.participants,
        {
          id: "remote-alice",
          identity: aliceIdentity,
          name: "Alice",
          local: false,
          state: "active",
          speaking: false,
          connection_quality: "excellent",
          encrypted: true,
          publications: [
            {
              id: "TR_ALICE_SCREEN",
              name: "screen_share",
              kind: "video",
              source: "screen_share",
              mime_type: "video/av1",
              muted: false,
              subscription: "subscribed",
              encrypted: true,
            },
          ],
        },
      ],
    });
    state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.watchedVideoStreamKeys).toEqual([aliceKey]);
      expect(state.data.activePipStreamKey).toBe(aliceKey);
    }
  });

  it("tracks session-scoped isLocalPreviewPaused and resets it on leave, join, and session end", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(false);

    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    useVoiceStore.getState().setLocalPreviewPaused(true);
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(true);

    await useVoiceStore.getState().leaveCall();
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(false);

    useVoiceStore.getState().setLocalPreviewPaused(true);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(false);

    useVoiceStore.getState().setLocalPreviewPaused(true);
    useVoiceStore.getState().applySessionEnded("session-1");
    expect(useVoiceStore.getState().isLocalPreviewPaused).toBe(false);
  });
});
