import type { Room } from "livekit-client";
import type {
  VoipE2eeStatus,
  VoipRoomParticipant,
} from "@/core/types";
import {
  collectAudioPublications,
  collectAudioTracks,
  collectParticipants,
  collectSubscribedRemoteVideoStreamKeys,
  collectVideoPublications,
  collectVideoTracks,
} from "../media/publications";
import { reconcileWatchedVideoState } from "../model/watched-streams";
import type { VoiceSession } from "../model/voice-types";
import { createParticipantUserIdMap } from "@/shared/matrix-participant-identity";

export type VoiceSessionSnapshot = Omit<
  VoiceSession,
  "isMuted" | "isPushToTalkEnabled" | "isPushToTalkActive" | "isTransmitting"
>;

interface CreateVoiceSessionSnapshotOptions {
  room: Room;
  sessionId: string;
  roomId: string;
  clientId: string;
  liveKitServerUrl: string;
  e2eeStatus: VoipE2eeStatus;
  participantMemberships: readonly VoipRoomParticipant[];
  mediaError: string | null;
}

interface LiveKitRoomWithSignalLatency {
  engine?: {
    client?: {
      rtt?: unknown;
    };
  };
}

interface AudioRtpStats extends RTCStats {
  kind?: string;
  localId?: string;
  mediaType?: string;
  packetsLost?: number;
  packetsReceived?: number;
  packetsSent?: number;
  remoteId?: string;
}

interface AudioTrackWithRtcStats {
  getRTCStatsReport?: () => Promise<RTCStatsReport | undefined>;
}

export function getLiveKitSignalLatencyMs(room: Room | null): number | null {
  const rtt = (room as LiveKitRoomWithSignalLatency | null)?.engine?.client?.rtt;
  if (typeof rtt !== "number" || !Number.isFinite(rtt) || rtt <= 0) {
    return null;
  }
  return Math.round(rtt);
}

export function createVoiceSessionSnapshot({
  room,
  sessionId,
  roomId,
  clientId,
  liveKitServerUrl,
  e2eeStatus,
  participantMemberships,
  mediaError,
}: CreateVoiceSessionSnapshotOptions): VoiceSessionSnapshot {
  const videoPublications = collectVideoPublications(room);
  const watchedState = reconcileWatchedVideoState({
    roomId,
    videoPublications,
    subscribedRemoteStreamKeys: collectSubscribedRemoteVideoStreamKeys(room, roomId),
  });
  return {
    sessionId,
    roomId,
    clientId,
    liveKitServerUrl,
    isDeafened: false,
    e2eeRequired: e2eeStatus.e2ee_required,
    e2eeEnabled: e2eeStatus.e2ee_required ? room.isE2EEEnabled : false,
    e2eeSetup: e2eeStatus.e2ee_required ? room.hasE2EESetup : false,
    e2eeKeyId: e2eeStatus.key_id,
    e2eeAuthority: e2eeStatus.authority,
    e2eeVerificationRequired: e2eeStatus.verification_required,
    e2eeError: e2eeStatus.error_message,
    participants: collectParticipants(room),
    participantUserIds: createParticipantUserIdMap(
      collectParticipants(room),
      participantMemberships,
    ),
    activeSpeakers: [],
    participantMuteStates: {},
    isCameraSharing: room.localParticipant.isCameraEnabled,
    isCameraSharingPending: false,
    isScreenSharing: room.localParticipant.isScreenShareEnabled,
    isScreenSharingPending: false,
    mediaError,
    videoPublications,
    videoTracks: collectVideoTracks(room),
    audioPublications: collectAudioPublications(room),
    audioTracks: collectAudioTracks(room),
    watchedVideoStreamKeys: watchedState.watchedVideoStreamKeys,
    activePipStreamKey: watchedState.activePipStreamKey,
    focusedUserId: null,
  };
}

export {
  applyNativeMediaSnapshot,
  applyNativeParticipantMemberships,
  createNativeVoiceSessionSnapshot,
} from "./native-session";

function isAudioRtpStats(stats: AudioRtpStats): boolean {
  if (
    stats.type !== "inbound-rtp" &&
    stats.type !== "outbound-rtp" &&
    stats.type !== "remote-inbound-rtp"
  ) {
    return false;
  }
  if (stats.kind && stats.kind !== "audio") return false;
  if (stats.mediaType && stats.mediaType !== "audio") return false;
  return true;
}

function addPacketLossSample(
  current: { packetsLost: number; packetsTotal: number },
  lost: number,
  total: number,
): void {
  if (!Number.isFinite(lost) || !Number.isFinite(total) || total <= 0) return;
  current.packetsLost += Math.max(0, lost);
  current.packetsTotal += total;
}

export function collectAudioPacketStats(report: RTCStatsReport): {
  packetsLost: number;
  packetsTotal: number;
} {
  const totals = { packetsLost: 0, packetsTotal: 0 };
  const outboundByRemoteId = new Map<string, AudioRtpStats>();
  const outboundStats: AudioRtpStats[] = [];
  const remoteInboundIds = new Set<string>();

  report.forEach((entry) => {
    const stats = entry as AudioRtpStats;
    if (!isAudioRtpStats(stats)) return;

    if (stats.type === "outbound-rtp") {
      outboundStats.push(stats);
      if (stats.remoteId) outboundByRemoteId.set(stats.remoteId, stats);
      return;
    }

    if (typeof stats.packetsLost !== "number") return;

    if (stats.type === "inbound-rtp") {
      if (typeof stats.packetsReceived !== "number") return;
      addPacketLossSample(
        totals,
        stats.packetsLost,
        stats.packetsReceived + Math.max(0, stats.packetsLost),
      );
      return;
    }

    remoteInboundIds.add(stats.id);
    const outboundPacketsSent = outboundByRemoteId.get(stats.id)?.packetsSent;
    const packetsTotal =
      typeof outboundPacketsSent === "number"
        ? outboundPacketsSent
        : typeof stats.packetsReceived === "number"
          ? stats.packetsReceived + Math.max(0, stats.packetsLost)
          : null;
    if (packetsTotal === null) return;
    addPacketLossSample(totals, stats.packetsLost, packetsTotal);
  });

  for (const stats of outboundStats) {
    if (stats.remoteId && remoteInboundIds.has(stats.remoteId)) continue;
    if (
      typeof stats.packetsLost !== "number" ||
      typeof stats.packetsSent !== "number"
    ) {
      continue;
    }
    addPacketLossSample(totals, stats.packetsLost, stats.packetsSent);
  }

  return totals;
}

export async function getLiveKitAudioPacketLossPercent(
  session: VoiceSession,
): Promise<number | null> {
  const reports = await Promise.all(
    session.audioTracks.map(async ({ track }) => {
      const statsTrack = track as AudioTrackWithRtcStats;
      return statsTrack.getRTCStatsReport?.().catch(() => undefined);
    }),
  );

  let packetsLost = 0;
  let packetsTotal = 0;
  for (const report of reports) {
    if (!report) continue;
    const packetStats = collectAudioPacketStats(report);
    packetsLost += packetStats.packetsLost;
    packetsTotal += packetStats.packetsTotal;
  }

  if (packetsTotal <= 0) return null;
  return (packetsLost / packetsTotal) * 100;
}
