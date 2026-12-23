import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { getRoomVoiceVideoStats } from "@/core/bridge/voip";
import type { VoipVideoStreamStats } from "@/core/types";
import { useVoiceStore } from "../state/voice-store";
import {
  selectScreenShareRuntime,
  useNativeMediaRuntimeStore,
} from "../state/native-media-runtime-store";
import type { NativeVoiceVideoTrack } from "../model/voice-types";
import {
  buildPreviousRtpSample,
  formatBitrate,
  formatBuffer,
  formatCodec,
  formatFps,
  formatFrames,
  formatImplementationDetails,
  formatKeyframes,
  formatNetwork,
  formatPacing,
  formatPackets,
  formatQp,
  formatQuality,
  formatTransportResolution,
  formatViewportResolution,
  framePacingSnapshot,
} from "./video-stats-format";
import { recordFramePacingInterval } from "./video-frame-pacing";
import { VideoStatsForNerdsPanel } from "./video-stats-panel";
import type {
  ExtendedRtpStats,
  PreviousRtpSample,
  VideoDebugStats,
  VideoFramePacingState,
} from "./video-stats-types";

import { snapshotNativeVideoReceiver } from "../presentation/native-video-receiver-profile";

interface NativeVideoStatsOptions {
  canvasRef: RefObject<Element | null>;
  enabled: boolean;
  track: NativeVoiceVideoTrack;
}

export function useNativeVideoStatsForNerds({
  canvasRef,
  enabled,
  track,
}: NativeVideoStatsOptions): {
  onFramePresented: (presentationTime: number) => void;
  overlay: ReactNode;
} {
  const pacingRef = useRef<VideoFramePacingState>(emptyPacingState());

  const onFramePresented = useCallback((presentationTime: number) => {
    if (!enabled) return;
    const pacing = pacingRef.current;
    if (pacing.lastPresentationTime !== null) {
      const interval = presentationTime - pacing.lastPresentationTime;
      if (interval > 0 && interval < 1_000) {
        recordFramePacingInterval(pacing, interval);
      }
    }
    pacing.lastPresentationTime = presentationTime;
    pacing.lastPresentedFrames = (pacing.lastPresentedFrames ?? 0) + 1;
  }, [enabled]);

  useEffect(() => {
    pacingRef.current = emptyPacingState();
  }, [track.trackSid]);

  return {
    onFramePresented,
    overlay: enabled ? (
      <NativeVideoStatsForNerdsOverlayContent
        canvasRef={canvasRef}
        pacingRef={pacingRef}
        track={track}
      />
    ) : null,
  };
}

interface NativeVideoStatsForNerdsOverlayContentProps {
  canvasRef: RefObject<Element | null>;
  pacingRef: RefObject<VideoFramePacingState>;
  track: NativeVoiceVideoTrack;
}

function NativeVideoStatsForNerdsOverlayContent({
  canvasRef,
  pacingRef,
  track,
}: NativeVideoStatsForNerdsOverlayContentProps) {
  const sessionId = useVoiceStore((state) =>
    state.joinState.status === "success" ? state.joinState.data.sessionId : null
  );
  const captureResolution = useNativeMediaRuntimeStore((state) => {
    const runtime = selectScreenShareRuntime(state, sessionId);
    return runtime ? `${runtime.width}x${runtime.height}` : null;
  });
  const captureEncoder = useNativeMediaRuntimeStore((state) =>
    selectScreenShareRuntime(state, sessionId)?.encoder ?? null,
  );
  const captureHardwareAccelerated = useNativeMediaRuntimeStore((state) =>
    selectScreenShareRuntime(state, sessionId)?.acceleration === "hardware",
  );
  const [stats, setStats] = useState<VideoDebugStats | null>(null);
  const previousSampleRef = useRef<PreviousRtpSample | null>(null);

  useEffect(() => {
    previousSampleRef.current = null;
    setStats(null);
  }, [track.trackSid]);

  useEffect(() => {
    if (!sessionId) {
      setStats(null);
      return;
    }
    const activeSessionId = sessionId;
    let cancelled = false;

    async function poll(): Promise<void> {
      const sample = await getRoomVoiceVideoStats(
        activeSessionId,
        track.participantIdentity,
        track.trackSid,
      ).catch(() => null);
      if (cancelled || !sample) return;
      const rtpStats = toExtendedRtpStats(sample);
      const previous = previousSampleRef.current;
      previousSampleRef.current = buildPreviousRtpSample(rtpStats);
      const pacing = framePacingSnapshot(pacingRef.current);
      const outgoing = sample.direction === "outgoing";
      setStats({
        nativeReceive: receiveDiagnostics(sample, track.frameSourceId),
        captureResolution: outgoing ? captureResolution ?? "--" : "--",
        codec: formatCodec({
          id: "native-codec",
          timestamp: sample.sampled_at_ms,
          type: "codec",
          mimeType: sample.mime_type,
          payloadType: sample.payload_type ?? undefined,
        }),
        implementation: formatImplementationDetails(
          outgoing,
          outgoing ? captureEncoder ?? sample.implementation ?? undefined : sample.implementation ?? undefined,
          outgoing ? captureHardwareAccelerated : sample.power_efficient ?? undefined,
        ),
        transportDirection: outgoing ? "transmit" : "receive",
        transportResolution: formatTransportResolution(rtpStats),
        viewportResolution: formatViewportResolution(canvasRef.current),
        fps: formatFps(rtpStats, pacing, previous),
        bitrate: formatBitrate(rtpStats, previous),
        keyframes: formatKeyframes(rtpStats, previous),
        frames: formatFrames(rtpStats),
        pacing: formatPacing(rtpStats, pacing, previous),
        buffer: formatBuffer(rtpStats, previous),
        packets: formatPackets(rtpStats),
        network: formatNetwork(rtpStats),
        quality: formatQuality(rtpStats),
        qp: formatQp(rtpStats, previous),
        audioStreams: [],
        timestamp: sample.sampled_at_ms,
      });
    }

    void poll();
    const interval = window.setInterval(() => void poll(), 1_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [
    canvasRef,
    captureEncoder,
    captureHardwareAccelerated,
    captureResolution,
    sessionId,
    track.participantIdentity,
    track.trackSid,
  ]);

  return stats ? <VideoStatsForNerdsPanel stats={stats} /> : null;
}

function emptyPacingState(): VideoFramePacingState {
  return {
    intervalCursor: 0,
    lastPresentationTime: null,
    lastPresentedFrames: null,
    intervals: [],
    processingDurationCursor: 0,
    processingDurations: [],
  };
}

function toExtendedRtpStats(sample: VoipVideoStreamStats): ExtendedRtpStats {
  const outgoing = sample.direction === "outgoing";
  return {
    id: `native-${sample.direction}`,
    timestamp: sample.sampled_at_ms,
    type: outgoing ? "outbound-rtp" : "inbound-rtp",
    kind: "video",
    mimeType: sample.mime_type,
    bytesSent: outgoing ? sample.bytes : undefined,
    bytesReceived: outgoing ? undefined : sample.bytes,
    packetsSent: outgoing ? sample.packets : undefined,
    packetsReceived: outgoing ? undefined : sample.packets,
    packetsLost: sample.packets_lost ?? undefined,
    frameWidth: sample.frame_width || undefined,
    frameHeight: sample.frame_height || undefined,
    framesPerSecond: sample.frames_per_second_millihertz / 1_000,
    framesReceived: sample.frames_received ?? undefined,
    framesDecoded: sample.frames_decoded ?? undefined,
    framesDropped: sample.frames_dropped ?? undefined,
    framesSent: sample.frames_sent ?? undefined,
    framesEncoded: sample.frames_encoded ?? undefined,
    keyFramesEncoded: outgoing ? sample.key_frames : undefined,
    keyFramesDecoded: outgoing ? undefined : sample.key_frames,
    qpSum: sample.qp_sum,
    jitter: sample.jitter_micros === null ? undefined : sample.jitter_micros / 1_000_000,
    jitterBufferDelay: sample.jitter_buffer_delay_micros === null
      ? undefined
      : sample.jitter_buffer_delay_micros / 1_000_000,
    jitterBufferTargetDelay: sample.jitter_buffer_target_delay_micros === null
      ? undefined
      : sample.jitter_buffer_target_delay_micros / 1_000_000,
    jitterBufferMinimumDelay: sample.jitter_buffer_minimum_delay_micros === null
      ? undefined
      : sample.jitter_buffer_minimum_delay_micros / 1_000_000,
    jitterBufferEmittedCount: sample.jitter_buffer_emitted_count ?? undefined,
    configuredJitterBufferMinimumDelay:
      sample.configured_jitter_buffer_minimum_delay_micros === null
        ? undefined
        : sample.configured_jitter_buffer_minimum_delay_micros / 1_000_000,
    jitterBufferMinimumDelayState: sample.jitter_buffer_minimum_delay_state,
    totalInterFrameDelay: sample.total_inter_frame_delay_micros === null
      ? undefined
      : sample.total_inter_frame_delay_micros / 1_000_000,
    nackCount: sample.nack_count,
    firCount: sample.fir_count,
    pliCount: sample.pli_count,
    roundTripTime: sample.round_trip_time_micros === null
      ? undefined
      : sample.round_trip_time_micros / 1_000_000,
    fractionLost: sample.fraction_lost_ppm === null
      ? undefined
      : sample.fraction_lost_ppm / 1_000_000,
    targetBitrate: sample.target_bitrate_bps ?? undefined,
    totalDecodeTime: sample.total_decode_time_micros === null
      ? undefined
      : sample.total_decode_time_micros / 1_000_000,
    packetsDiscarded: sample.packets_discarded ?? undefined,
    retransmittedPacketsReceived: sample.retransmitted_packets_received ?? undefined,
    availableIncomingBitrate: sample.available_incoming_bitrate_bps ?? undefined,
    receiverId: sample.receiver_id ?? undefined,
    mid: sample.mid ?? undefined,
    ssrc: sample.ssrc ?? undefined,
    candidatePairId: sample.candidate_pair_id ?? undefined,
    localCandidateId: sample.local_candidate_id ?? undefined,
    remoteCandidateId: sample.remote_candidate_id ?? undefined,
    qualityLimitationReason: sample.quality_limitation_reason ?? undefined,
    scalabilityMode: sample.scalability_mode ?? undefined,
  };
}

function receiveDiagnostics(sample: VoipVideoStreamStats, frameSourceId: string): VideoDebugStats["nativeReceive"] {
  const native = sample.native_receive;
  if (!native) return undefined;
  const decoder = native.decoder;
  const presentation = native.presentation;
  const renderer = snapshotNativeVideoReceiver(frameSourceId);
  const hardware = decoder?.hardware_decoding;
  return {
    path: `${decoder?.backend ?? sample.implementation ?? "--"} (${hardware == null ? "unknown" : hardware ? "hardware decode" : "software decode"}); ${renderer?.preparationPath ?? presentation.preparation_path ?? "--"}`,
    devices: `decode ${decoder?.device ?? "--"}; import ${presentation.import_device ?? "unreported"}`,
    failures: `decode ${decoder?.decode_failures ?? 0}, export ${decoder?.export_failures ?? 0}, prepare ${(decoder?.preparation_failures ?? 0) + presentation.preparation_failures}, import ${presentation.import_failures}, transport ${presentation.transport_failures}; ${decoder?.fallback_reason ?? presentation.failure ?? "none"}`,
    stages: `input ${decoder?.inputs ?? "--"} → decoded ${decoder?.decoded ?? sample.frames_decoded ?? "--"} → output ${decoder?.outputs ?? "--"} → submitted ${presentation.submitted} → arrived ${renderer?.counters.rendererArrived ?? 0} → presented ${renderer?.counters.presented ?? 0}; drops ${(decoder?.dropped ?? 0) + presentation.dropped}`,
    resources: `presentation ${presentation.live_leases} leases / ${presentation.live_fds} FDs / ${(presentation.live_bytes / 1048576).toFixed(1)} MiB; worker ${decoder?.live_leases ?? 0} leases / ${decoder?.live_fds ?? 0} export FDs / ${((decoder?.live_bytes ?? 0) / 1048576).toFixed(1)} MiB; restarts ${decoder?.restarts ?? 0}`,
  };
}
