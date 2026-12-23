import type { Room } from "livekit-client";
import type { VoipVoiceConnectionStats } from "@/core/types";
import type {
  VoiceConnectionStatsSample,
  VoiceSession,
} from "../model/voice-types";
import {
  getLiveKitAudioPacketLossPercent,
  getLiveKitSignalLatencyMs,
} from "./session";

export interface VoiceConnectionStatsCollector {
  collect(session: VoiceSession): Promise<VoiceConnectionStatsSample>;
}

interface CreateVoiceConnectionStatsCollectorOptions {
  getBrowserRoom: () => Room | null;
  getNativeStats: (sessionId: string) => Promise<VoipVoiceConnectionStats>;
}

export function createVoiceConnectionStatsCollector({
  getBrowserRoom,
  getNativeStats,
}: CreateVoiceConnectionStatsCollectorOptions): VoiceConnectionStatsCollector {
  const browserAdapter: VoiceConnectionStatsCollector = {
    async collect(session) {
      const room = getBrowserRoom();
      if (!room) {
        throw new Error("Browser LiveKit room is unavailable");
      }
      return {
        sessionId: session.sessionId,
        latencyMs: getLiveKitSignalLatencyMs(room),
        packetLossPercent: await getLiveKitAudioPacketLossPercent(session),
      };
    },
  };

  const nativeAdapter: VoiceConnectionStatsCollector = {
    async collect(session) {
      const stats = await getNativeStats(session.sessionId);
      if (stats.session_id !== session.sessionId) {
        throw new Error("Native voice connection stats targeted another session");
      }
      return {
        sessionId: stats.session_id,
        latencyMs: stats.latency_ms,
        packetLossPercent: stats.packet_loss_percent,
      };
    },
  };

  return {
    collect: (session) =>
      session.nativeMedia
        ? nativeAdapter.collect(session)
        : browserAdapter.collect(session),
  };
}
