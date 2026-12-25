import type { Room } from "livekit-client";
import type { VoiceParticipantMediaRecovery } from "../e2ee/e2ee";
import type { VoiceLocalMicrophoneController } from "../media/local-microphone";

export interface DetachedLiveKitSession {
  room: Room | null;
  worker: Worker | null;
}

export interface DetachActiveLiveKitSessionOptions {
  releaseRemoteAudio?: boolean;
  resetMicrophone?: "session" | "manual" | "none";
}

interface ActiveLiveKitSessionOptions {
  localMicrophone: Pick<
    VoiceLocalMicrophoneController,
    "clearManualMute" | "resetSessionState"
  >;
  mediaRecovery: VoiceParticipantMediaRecovery;
  releaseRemoteAudioElements: () => void;
  isDeafened?: () => boolean;
}

export class ActiveLiveKitSession {
  private room: Room | null = null;
  private sessionId: string | null = null;

  constructor(private readonly options: ActiveLiveKitSessionOptions) {}

  getRoom(): Room | null {
    return this.room;
  }

  setRoom(room: Room | null): void {
    this.room = room;
  }

  getActiveSessionId(): string | null {
    return this.sessionId;
  }

  setActiveSessionId(sessionId: string | null): void {
    this.sessionId = sessionId;
  }

  detach({
    releaseRemoteAudio = true,
    resetMicrophone = "none",
  }: DetachActiveLiveKitSessionOptions = {}): DetachedLiveKitSession {
    const room = this.room;
    this.room = null;
    if (releaseRemoteAudio) this.options.releaseRemoteAudioElements();
    this.options.mediaRecovery.clear();
    this.sessionId = null;
    if (resetMicrophone === "session") {
      this.options.localMicrophone.resetSessionState();
    } else if (resetMicrophone === "manual") {
      this.options.localMicrophone.clearManualMute();
    }
    return { room, worker: null };
  }

  recoverRemoteParticipantMedia(
    participantIdentity: string,
    sessionId: string | null,
  ): void {
    this.options.mediaRecovery.recover({
      room: this.room,
      participantIdentity,
      sessionId,
      activeSessionId: this.sessionId,
      isDeafened: this.options.isDeafened?.() ?? false,
    });
  }
}
