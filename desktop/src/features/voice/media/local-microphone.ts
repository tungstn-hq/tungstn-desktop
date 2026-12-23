import type { Room } from "livekit-client";
import type { VoiceSession } from "../model/voice-types";

type MutableVoiceSession = Omit<
  VoiceSession,
  "isMuted" | "isPushToTalkEnabled" | "isPushToTalkActive" | "isTransmitting"
> & {
  isMuted?: boolean;
  isPushToTalkEnabled?: boolean;
  isPushToTalkActive?: boolean;
  isTransmitting?: boolean;
};

export class VoiceLocalMicrophoneController {
  private manualMicMuted = false;
  private pushToTalkConfigured = false;
  private pushToTalkActive = false;
  private pushToTalkRevision = 0;

  setManualMuted(muted: boolean): boolean {
    if (this.manualMicMuted === muted) return false;
    this.manualMicMuted = muted;
    return true;
  }

  setPushToTalkConfigured(configured: boolean): boolean {
    if (this.pushToTalkConfigured === configured) return false;
    this.pushToTalkConfigured = configured;
    if (!configured) this.pushToTalkActive = false;
    this.pushToTalkRevision += 1;
    return true;
  }

  setPushToTalkActive(active: boolean): boolean {
    if (active && !this.pushToTalkConfigured) return false;
    if (this.pushToTalkActive === active) return false;
    this.pushToTalkActive = active;
    this.pushToTalkRevision += 1;
    return true;
  }

  resetSessionState(): void {
    this.manualMicMuted = false;
    if (this.pushToTalkActive) this.pushToTalkRevision += 1;
    this.pushToTalkActive = false;
  }

  clearManualMute(): void {
    this.manualMicMuted = false;
  }

  isPushToTalkGateEnabled(): boolean {
    return this.pushToTalkConfigured || this.pushToTalkActive;
  }

  microphoneTransmissionState(): { enabled: boolean; revision: number } {
    return {
      enabled: !this.isPushToTalkGateEnabled() || this.pushToTalkActive,
      revision: this.pushToTalkRevision,
    };
  }

  isMicrophoneEnabled(session: Pick<VoiceSession, "isDeafened">): boolean {
    if (this.manualMicMuted || session.isDeafened) return false;
    return this.microphoneTransmissionState().enabled;
  }

  withLocalVoiceState(session: MutableVoiceSession): VoiceSession {
    const pttEnabled = this.isPushToTalkGateEnabled();
    const transmitting =
      pttEnabled && this.pushToTalkActive && this.isMicrophoneEnabled(session);
    return {
      ...session,
      isMuted: this.manualMicMuted || session.isDeafened,
      isPushToTalkEnabled: pttEnabled,
      isPushToTalkActive: this.pushToTalkActive,
      isTransmitting: transmitting,
    };
  }
}

export async function applyLocalMicrophoneState(
  room: Room | null | undefined,
  controller: VoiceLocalMicrophoneController,
  session: VoiceSession,
): Promise<void> {
  await room?.localParticipant.setMicrophoneEnabled(
    controller.isMicrophoneEnabled(session),
  );
}
