import type { Room } from "livekit-client";
import type { VoiceParticipantMediaRecovery } from "../e2ee/e2ee";
import { withMediaTrackState } from "./publications";
import { setRemoteVideoTrackWatchState } from "./remote-video-watch";
import type { VoiceJoinState } from "../model/voice-types";

interface VoiceRemoteVideoWatchActionsOptions {
  mediaRecovery: VoiceParticipantMediaRecovery;
  getRoom: () => Room | null;
  getJoinState: () => VoiceJoinState;
  setJoinState: (joinState: VoiceJoinState) => void;
  getSuppressedStreamKeys?: (sessionId: string) => ReadonlySet<string> | undefined;
  setNativeRemoteVideoWatched: (
    sessionId: string,
    participantIdentity: string,
    trackSid: string,
    watched: boolean,
  ) => Promise<void>;
}

export class VoiceRemoteVideoWatchActions {
  constructor(private readonly options: VoiceRemoteVideoWatchActionsOptions) {}

  async watchRemoteVideoTrack(
    participantIdentity: string,
    trackSid: string,
  ): Promise<void> {
    await this.setRemoteVideoTrackWatched(participantIdentity, trackSid, true);
  }

  async stopWatchingRemoteVideoTrack(
    participantIdentity: string,
    trackSid: string,
  ): Promise<void> {
    await this.setRemoteVideoTrackWatched(participantIdentity, trackSid, false);
  }

  private async setRemoteVideoTrackWatched(
    participantIdentity: string,
    trackSid: string,
    watched: boolean,
  ): Promise<void> {
    const state = this.options.getJoinState();
    if (state.status !== "success") return;
    if (state.data.nativeMedia) {
      await this.options.setNativeRemoteVideoWatched(
        state.data.sessionId,
        participantIdentity,
        trackSid,
        watched,
      );
      return;
    }

    const room = this.options.getRoom();
    if (!room) return;
    const updated = setRemoteVideoTrackWatchState({
      mediaRecovery: this.options.mediaRecovery,
      room,
      sessionId: state.data.sessionId,
      participantIdentity,
      trackSid,
      watched,
      isDeafened: state.data.isDeafened,
    });
    if (!updated) return;

    const nextState = this.options.getJoinState();
    const nextRoom = this.options.getRoom();
    if (nextState.status !== "success" || !nextRoom) return;
    const suppressedStreamKeys = this.options.getSuppressedStreamKeys?.(
      nextState.data.sessionId,
    );
    this.options.setJoinState({
      status: "success",
      data: suppressedStreamKeys
        ? withMediaTrackState(nextState.data, nextRoom, suppressedStreamKeys)
        : withMediaTrackState(nextState.data, nextRoom),
    });
  }
}
