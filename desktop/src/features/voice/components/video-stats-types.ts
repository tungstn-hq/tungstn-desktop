import type { VoiceAudioTrack, VoiceVideoTrack } from "../state/voice-store";

export interface VideoDebugStats {
  nativeReceive?: { path: string; devices: string; failures: string; stages: string; resources: string; };
  captureResolution: string;
  codec: string;
  implementation: string;
  transportDirection: "receive" | "transmit";
  transportResolution: string;
  viewportResolution: string;
  fps: string;
  bitrate: string;
  keyframes: string;
  frames: string;
  pacing: string;
  buffer: string;
  packets: string;
  network: string;
  quality: string;
  qp: string;
  audioStreams: string[];
  timestamp: number;
}

export interface VideoFramePacingSnapshot {
  fps: number | null;
  avgIntervalMs: number | null;
  intervalP05Ms: number | null;
  intervalP95Ms: number | null;
  jitterMs: number | null;
  processingMs: number | null;
}

export interface VideoFramePacingState {
  intervalCursor: number;
  lastPresentationTime: number | null;
  lastPresentedFrames: number | null;
  intervals: number[];
  processingDurationCursor: number;
  processingDurations: number[];
}

export interface RtcCodecStats extends RTCStats {
  mimeType?: string;
  payloadType?: number;
}

export interface ExtendedRtpStats extends RTCStats {
  bytesReceived?: number;
  bytesSent?: number;
  codecId?: string;
  decoderImplementation?: string;
  encoderImplementation?: string;
  firCount?: number;
  frameHeight?: number;
  frameWidth?: number;
  framesDecoded?: number;
  framesDropped?: number;
  framesEncoded?: number;
  framesPerSecond?: number;
  framesReceived?: number;
  framesSent?: number;
  jitterBufferDelay?: number;
  jitterBufferTargetDelay?: number;
  jitterBufferMinimumDelay?: number;
  jitterBufferEmittedCount?: number;
  configuredJitterBufferMinimumDelay?: number;
  jitterBufferMinimumDelayState?: "not_configured" | "deferred" | "requested" | "unavailable";
  keyFramesDecoded?: number;
  keyFramesEncoded?: number;
  kind?: string;
  mediaType?: string;
  mimeType?: string;
  nackCount?: number;
  packetsLost?: number;
  packetsReceived?: number;
  packetsSent?: number;
  packetsDiscarded?: number;
  retransmittedPacketsReceived?: number;
  pliCount?: number;
  powerEfficientDecoder?: boolean;
  powerEfficientEncoder?: boolean;
  qpSum?: number;
  qualityLimitationReason?: string;
  roundTripTime?: number;
  fractionLost?: number;
  rid?: string;
  scalabilityMode?: string;
  totalInterFrameDelay?: number;
  targetBitrate?: number;
  totalDecodeTime?: number;
  availableIncomingBitrate?: number;
  receiverId?: string;
  mid?: string;
  ssrc?: number;
  candidatePairId?: string;
  localCandidateId?: string;
  remoteCandidateId?: string;
  audioLevel?: number;
  jitter?: number;
  totalAudioEnergy?: number;
  totalSamplesDuration?: number;
}

export interface PreviousRtpSample {
  id: string;
  type: string;
  ssrc: number | null;
  bytes: number | null;
  frames: number | null;
  frameCounter: "framesEncoded" | "framesDecoded" | "framesSent" | "framesReceived" | null;
  keyframes: number | null;
  qpSum: number | null;
  receiverId: string | null;
  jitterBufferDelay: number | null;
  jitterBufferTargetDelay: number | null;
  jitterBufferMinimumDelay: number | null;
  jitterBufferEmittedCount: number | null;
  totalInterFrameDelay: number | null;
  timestamp: number;
}

export interface PreviousAudioSample {
  bytes: number | null;
  timestamp: number;
}

export type StatsEnabledVideoTrack = VoiceVideoTrack["track"] & {
  getRTCStatsReport?: () => Promise<RTCStatsReport | undefined>;
  getDecoderImplementation?: () => string | undefined;
};

export type StatsEnabledAudioTrack = VoiceAudioTrack["track"] & {
  getRTCStatsReport?: () => Promise<RTCStatsReport | undefined>;
};
