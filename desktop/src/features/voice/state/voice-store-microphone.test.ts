// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import {
  bridgeMocks,
  nativeJoinResult,
  notificationSoundMocks,
  setupVoiceStoreTest,
} from "./voice-store-test-helpers";
import { useVoiceStore } from "./voice-store";

describe("voice-store native microphone controls", () => {
  setupVoiceStoreTest();

  it("routes mute and deafen changes to the Rust media actor", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    notificationSoundMocks.playCommonSoundEvent.mockClear();

    await useVoiceStore.getState().setMuted(true);
    await useVoiceStore.getState().setMuted(true);
    await useVoiceStore.getState().setMuted(false);
    await useVoiceStore.getState().setDeafened(true);
    await useVoiceStore.getState().setDeafened(true);
    await useVoiceStore.getState().setDeafened(false);

    expect(bridgeMocks.setRoomVoiceMicrophoneMuted.mock.calls).toEqual([
      ["session-1", true],
      ["session-1", false],
    ]);
    expect(bridgeMocks.setRoomVoiceDeafened.mock.calls).toEqual([
      ["session-1", true],
      ["session-1", false],
    ]);
    expect(notificationSoundMocks.playCommonSoundEvent.mock.calls).toEqual([
      ["mute-mic"],
      ["unmute-mic"],
      ["deafen-audio"],
      ["undeafen-audio"],
    ]);
  });

  it("preserves a manual mute across deafen and undeafen", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");

    await useVoiceStore.getState().setMuted(true);
    await useVoiceStore.getState().setDeafened(true);
    await useVoiceStore.getState().setDeafened(false);

    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.isMuted).toBe(true);
      expect(state.data.isDeafened).toBe(false);
    }
    expect(bridgeMocks.setRoomVoiceMicrophoneMuted).toHaveBeenCalledOnce();
    expect(bridgeMocks.setRoomVoiceMicrophoneMuted).toHaveBeenCalledWith(
      "session-1",
      true,
    );
  });

  it("sends push-to-talk transmission state to the native microphone", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());

    await useVoiceStore.getState().setPushToTalkConfigured(true);
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    const joinCall = bridgeMocks.joinRoomVoice.mock.calls[0];
    expect(joinCall?.[2]).toEqual(
      expect.objectContaining({ microphone_muted: false }),
    );
    expect(joinCall?.[3]).toBe(false);
    const initialTransmissionRevision = joinCall?.[4] as number;
    bridgeMocks.setRoomVoiceMicrophoneMuted.mockClear();
    bridgeMocks.setRoomVoiceMicrophoneTransmissionEnabled.mockClear();

    await useVoiceStore.getState().setPushToTalkActive(true);
    const activePttState = useVoiceStore.getState().joinState;
    expect(activePttState.status).toBe("success");
    if (activePttState.status === "success") {
      expect(activePttState.data.isMuted).toBe(false);
      expect(activePttState.data.isTransmitting).toBe(true);
    }
    await useVoiceStore.getState().setMuted(true);
    await useVoiceStore.getState().setPushToTalkActive(false);
    await useVoiceStore.getState().setPushToTalkActive(true);

    expect(bridgeMocks.setRoomVoiceMicrophoneMuted.mock.calls).toEqual([
      ["session-1", true],
    ]);
    const transmissionCalls =
      bridgeMocks.setRoomVoiceMicrophoneTransmissionEnabled.mock.calls;
    expect(transmissionCalls.map(([, enabled]) => enabled)).toEqual([
      true,
      false,
      true,
    ]);
    expect(transmissionCalls.map(([, , revision]) => revision)).toEqual([
      initialTransmissionRevision + 1,
      initialTransmissionRevision + 2,
      initialTransmissionRevision + 3,
    ]);
    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.isPushToTalkEnabled).toBe(true);
      expect(state.data.isPushToTalkActive).toBe(true);
      expect(state.data.isTransmitting).toBe(false);
      expect(state.data.isMuted).toBe(true);
    }
  });

  it("undeafens and unmutes atomically through the actor policy", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(nativeJoinResult());
    await useVoiceStore.getState().joinRoom("client-1", "!voice:example.org");
    await useVoiceStore.getState().setDeafened(true);
    bridgeMocks.setRoomVoiceDeafened.mockClear();

    await useVoiceStore.getState().setMuted(false);

    expect(bridgeMocks.setRoomVoiceDeafened).toHaveBeenCalledWith(
      "session-1",
      false,
    );
    const state = useVoiceStore.getState().joinState;
    expect(state.status).toBe("success");
    if (state.status === "success") {
      expect(state.data.isMuted).toBe(false);
      expect(state.data.isDeafened).toBe(false);
    }
  });
});
