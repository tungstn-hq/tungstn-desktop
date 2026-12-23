import type { Room } from "livekit-client";
import * as voipBridge from "@/core/bridge/voip";
import { playCommonSoundEvent } from "@/features/notifications";
import type {
  DetachedLiveKitSession,
  DetachActiveLiveKitSessionOptions,
} from "./active-livekit-session";
import {
  clearOutgoingRingForRoom,
  type OutgoingCallPublisher,
} from "../calls/call-ringing";
import { markRoomRecentlyLeft } from "../calls/call-lifecycle";
import type { VoiceJoinState } from "../model/voice-types";

export type {
  DetachedLiveKitSession,
  DetachActiveLiveKitSessionOptions,
} from "./active-livekit-session";

interface VoiceSessionLifecycleActionsOptions {
  getJoinState: () => VoiceJoinState;
  setJoinState: (joinState: VoiceJoinState) => void;
  detachActiveSession: (
    options?: DetachActiveLiveKitSessionOptions,
  ) => DetachedLiveKitSession;
  releaseScreenShareInputAudio: (room: Room | null) => Promise<void>;
  publishOutgoingCall: OutgoingCallPublisher;
}

export class VoiceSessionLifecycleActions {
  constructor(private readonly options: VoiceSessionLifecycleActionsOptions) {}

  async leaveCall(): Promise<void> {
    const state = this.options.getJoinState();
    if (state.status === "failure") {
      this.options.setJoinState({ status: "uninitialized" });
      return;
    }
    if (state.status !== "success") return;
    const { sessionId, roomId } = state.data;

    markRoomRecentlyLeft(roomId);
    clearOutgoingRingForRoom(roomId, this.options.publishOutgoingCall);

    // Clear state before disconnecting so the RoomEvent.Disconnected handler
    // sees status !== "success" and skips the redundant voip bridge leaveCall().
    this.options.setJoinState({ status: "uninitialized" });
    void playCommonSoundEvent("voice-chat-leave");

    const { room, worker } = this.options.detachActiveSession({
      resetMicrophone: "manual",
    });
    await this.options.releaseScreenShareInputAudio(room);
    // Keep the worker alive until livekit-client finishes tearing down the
    // encoded transform pipeline; terminating it first can leave Chromium in
    // a stale codec-registration state and trigger SDP codec-collision errors.
    if (room) await room.disconnect();
    worker?.terminate();

    await voipBridge.leaveCall(sessionId).catch(() => undefined);
  }

  applySessionEnded(sessionId: string): void {
    const state = this.options.getJoinState();
    if (state.status !== "success" || state.data.sessionId !== sessionId)
      return;

    markRoomRecentlyLeft(state.data.roomId);
    clearOutgoingRingForRoom(
      state.data.roomId,
      this.options.publishOutgoingCall,
    );
    const { room, worker } = this.options.detachActiveSession({
      resetMicrophone: "session",
    });
    void this.options.releaseScreenShareInputAudio(room);
    this.options.setJoinState({ status: "uninitialized" });
    void playCommonSoundEvent("voice-chat-leave");
    // Keep the worker alive until livekit-client finishes tearing down the
    // encoded transform pipeline. Terminating it first can leave Chromium in
    // a stale codec-registration state and trigger SDP codec-collision errors
    // on the next join.
    if (room) {
      void room
        .disconnect()
        .catch(() => undefined)
        .finally(() => worker?.terminate());
    } else {
      worker?.terminate();
    }
  }
}
