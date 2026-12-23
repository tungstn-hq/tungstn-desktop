import { logVoiceDebug } from "../model/voice-debug";
import type {
  VoiceConnectionStatsSample,
  VoiceJoinState,
  VoiceSession,
} from "../model/voice-types";
import type { VoiceConnectionStatsCollector } from "./connection-stats-collector";

interface VoiceConnectionStatsActionsOptions {
  collector: VoiceConnectionStatsCollector;
  getActiveSessionId: () => string | null;
  getConnectionStats: () => VoiceConnectionStatsSample | null;
  getJoinState: () => VoiceJoinState;
  setConnectionStats: (stats: VoiceConnectionStatsSample) => void;
}

export class VoiceConnectionStatsActions {
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly options: VoiceConnectionStatsActionsOptions) {}

  async refreshVoiceConnectionStats(): Promise<void> {
    const state = this.options.getJoinState();
    if (
      state.status !== "success" ||
      state.data.sessionId !== this.options.getActiveSessionId()
    ) {
      return;
    }

    const sessionId = state.data.sessionId;
    const existing = this.inFlight.get(sessionId);
    if (existing) {
      await existing;
      return;
    }

    const refresh = this.collectAndPublish(state.data);
    this.inFlight.set(sessionId, refresh);
    try {
      await refresh;
    } finally {
      if (this.inFlight.get(sessionId) === refresh) {
        this.inFlight.delete(sessionId);
      }
    }
  }

  private async collectAndPublish(session: VoiceSession): Promise<void> {
    let stats: VoiceConnectionStatsSample;
    try {
      stats = await this.options.collector.collect(session);
    } catch (error) {
      logVoiceDebug("voice connection stats refresh failed", {
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const nextState = this.options.getJoinState();
    if (
      nextState.status !== "success" ||
      nextState.data.sessionId !== session.sessionId ||
      this.options.getActiveSessionId() !== session.sessionId ||
      stats.sessionId !== session.sessionId
    ) {
      return;
    }
    const current = this.options.getConnectionStats();
    if (
      current?.sessionId === stats.sessionId &&
      current.latencyMs === stats.latencyMs &&
      current.packetLossPercent === stats.packetLossPercent
    ) {
      return;
    }

    this.options.setConnectionStats(stats);
  }
}
