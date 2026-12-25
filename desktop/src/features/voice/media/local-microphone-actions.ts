import { Track, type Room } from "livekit-client";
import * as voipBridge from "@/core/bridge/voip";
import { playCommonSoundEvent } from "@/features/notifications";
import {
  applyLocalMicrophoneState,
  type VoiceLocalMicrophoneController,
} from "./local-microphone";
import { participantHasWatchedCaptureVideo } from "./remote-video-watch";
import type { VoiceJoinState } from "../model/voice-types";

interface VoiceLocalMicrophoneActionsOptions {
  microphone: VoiceLocalMicrophoneController;
  getRoom: () => Room | null;
  getJoinState: () => VoiceJoinState;
  setJoinState: (joinState: VoiceJoinState) => void;
}

export class VoiceLocalMicrophoneActions {
  constructor(private readonly options: VoiceLocalMicrophoneActionsOptions) {}

  async setMuted(muted: boolean): Promise<void> {
    const state = this.options.getJoinState();
    if (state.status === "loading") {
      const isDeafened = muted ? state.isDeafened : false;
      if (state.manualMuted === muted && state.isDeafened === isDeafened) return;
      this.options.setJoinState({
        ...state,
        manualMuted: muted,
        isDeafened,
      });
      void playCommonSoundEvent(muted ? "mute-mic" : "unmute-mic");
      return;
    }
    if (state.status !== "success") return;
    if (!muted && state.data.isDeafened) {
      this.options.microphone.clearManualMute();
      await this.setDeafened(false);
      return;
    }
    if (state.data.nativeMedia) {
      if (state.data.isMuted === muted) return;
      await voipBridge.setRoomVoiceMicrophoneMuted(
        state.data.sessionId,
        muted,
      );
      this.options.microphone.setManualMuted(muted);
      this.options.setJoinState({
        ...state,
        data: this.options.microphone.withLocalVoiceState(state.data),
      });
      void playCommonSoundEvent(muted ? "mute-mic" : "unmute-mic");
      return;
    }
    if (!this.options.microphone.setManualMuted(muted)) return;

    const nextSession = this.options.microphone.withLocalVoiceState(state.data);
    this.options.setJoinState({
      ...state,
      data: nextSession,
    });
    if (state.data.microphoneState !== "starting") {
      await applyLocalMicrophoneState(
        this.options.getRoom(),
        this.options.microphone,
        nextSession,
      );
    }
    void playCommonSoundEvent(muted ? "mute-mic" : "unmute-mic");
  }

  async setDeafened(deafened: boolean): Promise<void> {
    const state = this.options.getJoinState();
    if (state.status === "loading") {
      if (state.isDeafened === deafened) return;
      this.options.setJoinState({ ...state, isDeafened: deafened });
      void playCommonSoundEvent(deafened ? "deafen-audio" : "undeafen-audio");
      return;
    }
    if (state.status !== "success") return;
    if (state.data.isDeafened === deafened) return;

    if (state.data.nativeMedia) {
      const nextSession = this.options.microphone.withLocalVoiceState({
        ...state.data,
        isDeafened: deafened,
      });
      await voipBridge.setRoomVoiceDeafened(state.data.sessionId, deafened);
      this.options.setJoinState({
        ...state,
        data: nextSession,
      });
      void playCommonSoundEvent(deafened ? "deafen-audio" : "undeafen-audio");
      return;
    }

    const nextSession = this.options.microphone.withLocalVoiceState({
      ...state.data,
      isDeafened: deafened,
    });

    this.setRemoteAudioEnabled(!deafened);

    this.options.setJoinState({
      ...state,
      data: nextSession,
    });
    if (state.data.microphoneState !== "starting") {
      await applyLocalMicrophoneState(
        this.options.getRoom(),
        this.options.microphone,
        nextSession,
      );
    }
    void playCommonSoundEvent(deafened ? "deafen-audio" : "undeafen-audio");
  }

  async setPushToTalkConfigured(configured: boolean): Promise<void> {
    if (!this.options.microphone.setPushToTalkConfigured(configured)) return;
    await this.applyPushToTalkState();
  }

  async setPushToTalkActive(active: boolean): Promise<void> {
    if (!this.options.microphone.setPushToTalkActive(active)) return;
    await this.applyPushToTalkState();
  }

  private async applyPushToTalkState(): Promise<void> {
    const state = this.options.getJoinState();
    if (state.status !== "success") return;

    const nextSession = this.options.microphone.withLocalVoiceState(state.data);
    this.options.setJoinState({
      status: "success",
      data: nextSession,
    });
    if (state.data.nativeMedia) {
      const transmission =
        this.options.microphone.microphoneTransmissionState();
      await voipBridge.setRoomVoiceMicrophoneTransmissionEnabled(
        state.data.sessionId,
        transmission.enabled,
        transmission.revision,
      );
      return;
    }
    await applyLocalMicrophoneState(
      this.options.getRoom(),
      this.options.microphone,
      nextSession,
    );
  }

  private setRemoteAudioEnabled(enabled: boolean): void {
    const room = this.options.getRoom();
    if (!room) return;
    for (const participant of room.remoteParticipants.values()) {
      const hasWatchedCaptureVideo =
        enabled
        && participantHasWatchedCaptureVideo(
          participant,
          (videoPub) => videoPub.isSubscribed,
        );
      for (const publication of participant.audioTrackPublications.values()) {
        publication.setEnabled(enabled);
        if (publication.source === Track.Source.ScreenShareAudio) {
          if (enabled) {
            if (hasWatchedCaptureVideo && !publication.isSubscribed) {
              publication.setSubscribed?.(true);
            }
          } else if (publication.isSubscribed) {
            publication.setSubscribed?.(false);
          }
        }
      }
    }
  }
}
