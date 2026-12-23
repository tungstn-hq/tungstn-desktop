import type { VoiceJoinAttemptContext } from "../model/voice-types";

export interface VoiceJoinAttempt extends VoiceJoinAttemptContext {
  cancelled: boolean;
}

export type BeginVoiceJoinAttemptResult =
  | { kind: "duplicate"; attempt: VoiceJoinAttempt }
  | {
      kind: "started";
      attempt: VoiceJoinAttempt;
      superseded: VoiceJoinAttempt | null;
    };

/** Owns the last-intent-wins generation used by the asynchronous join flow. */
export class VoiceJoinAttemptCoordinator {
  private current: VoiceJoinAttempt | null = null;
  private generation = 0;

  constructor(
    private readonly now: () => number = () => performance.now(),
  ) {}

  begin(clientId: string, roomId: string): BeginVoiceJoinAttemptResult {
    if (
      this.current &&
      !this.current.cancelled &&
      this.current.clientId === clientId &&
      this.current.roomId === roomId
    ) {
      return { kind: "duplicate", attempt: this.current };
    }

    const superseded = this.cancelCurrent();
    const startedAt = this.now();
    const attempt: VoiceJoinAttempt = {
      attemptId: `voice-join-${++this.generation}-${Math.round(startedAt)}`,
      clientId,
      roomId,
      startedAt,
      cancelled: false,
    };
    this.current = attempt;
    return { kind: "started", attempt, superseded };
  }

  cancelCurrent(): VoiceJoinAttempt | null {
    const attempt = this.current;
    if (!attempt) return null;
    attempt.cancelled = true;
    this.current = null;
    return attempt;
  }

  isCurrent(attempt: VoiceJoinAttempt): boolean {
    return this.current === attempt && !attempt.cancelled;
  }

  complete(attempt: VoiceJoinAttempt): void {
    if (this.current === attempt) this.current = null;
  }

  getCurrent(): VoiceJoinAttempt | null {
    return this.current;
  }
}
