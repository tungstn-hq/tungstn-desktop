import { logVoiceDebug } from "./voice-debug";
import type { VoiceJoinAttemptContext } from "./voice-types";

export type VoiceJoinPerformancePhase =
  | "requested"
  | "loading-committed"
  | "participant-snapshot-started"
  | "participant-snapshot-completed"
  | "previous-disconnect-started"
  | "previous-disconnect-completed"
  | "rust-command-started"
  | "rust-command-completed"
  | "e2ee-setup-completed"
  | "livekit-connect-started"
  | "livekit-signal-connected"
  | "livekit-connection-state"
  | "livekit-connect-completed"
  | "audio-output-started"
  | "audio-output-completed"
  | "renderer-e2ee-started"
  | "renderer-e2ee-completed"
  | "media-preferences-started"
  | "media-preferences-completed"
  | "microphone-permission-started"
  | "microphone-permission-completed"
  | "microphone-track-creation-started"
  | "microphone-track-creation-completed"
  | "microphone-started"
  | "microphone-completed"
  | "publication-started"
  | "publication-completed"
  | "transport-ready-committed"
  | "microphone-ready-committed"
  | "connected-committed"
  | "connected-ui-rendered"
  | "cancelled"
  | "cleanup-completed"
  | "failed";

export function markVoiceJoinPerformance(
  attempt: VoiceJoinAttemptContext,
  phase: VoiceJoinPerformancePhase,
  detail: Record<string, unknown> = {},
): void {
  const now = performance.now();
  const elapsedMs = now - attempt.startedAt;
  const markerDetail = {
    attemptId: attempt.attemptId,
    clientId: attempt.clientId,
    roomId: attempt.roomId,
    phase,
    elapsedMs,
    ...detail,
  };

  performance.mark(`voice-join:${attempt.attemptId}:${phase}`, {
    detail: markerDetail,
  });
  logVoiceDebug(`[voice] join:${phase}`, markerDetail);
}
