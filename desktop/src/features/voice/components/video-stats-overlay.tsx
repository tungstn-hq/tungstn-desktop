import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { VoiceAudioTrack, VoiceVideoTrack } from "../state/voice-store";
import { collectVideoDebugStats } from "./video-stats-collector";
import {
  recordFramePacingInterval,
  recordFrameProcessingDuration,
} from "./video-frame-pacing";
import { framePacingSnapshot } from "./video-stats-format";
import { VideoStatsForNerdsPanel } from "./video-stats-panel";
import type {
  PreviousAudioSample,
  PreviousRtpSample,
  VideoDebugStats,
  VideoFramePacingState,
} from "./video-stats-types";

interface VideoStatsForNerdsOverlayProps {
  track: VoiceVideoTrack;
  audioTracks: VoiceAudioTrack[];
  videoRef: RefObject<HTMLVideoElement | null>;
  enabled: boolean;
}

export function VideoStatsForNerdsOverlay({
  track,
  audioTracks,
  videoRef,
  enabled,
}: VideoStatsForNerdsOverlayProps) {
  const stats = useVideoDebugStats(track, audioTracks, videoRef, enabled);
  if (!stats) return null;

  return <VideoStatsForNerdsPanel stats={stats} />;
}

function useVideoDebugStats(
  track: VoiceVideoTrack,
  audioTracks: VoiceAudioTrack[],
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
): VideoDebugStats | null {
  const [stats, setStats] = useState<VideoDebugStats | null>(null);
  const previousSampleRef = useRef<PreviousRtpSample | null>(null);
  const previousAudioSamplesRef = useRef<Map<string, PreviousAudioSample>>(
    new Map(),
  );
  const latestTrackRef = useRef(track);
  const latestAudioTracksRef = useRef(audioTracks);
  const framePacingRef = useRef<VideoFramePacingState>({
    intervalCursor: 0,
    lastPresentationTime: null,
    lastPresentedFrames: null,
    intervals: [],
    processingDurationCursor: 0,
    processingDurations: [],
  });
  latestTrackRef.current = track;
  latestAudioTracksRef.current = audioTracks;

  const videoTrackKey = `${track.trackSid}:${track.source}`;
  const audioTrackKey = useMemo(
    () =>
      audioTracks
        .map((audioTrack) => `${audioTrack.trackSid}:${audioTrack.source}`)
        .join("|"),
    [audioTracks],
  );

  useEffect(() => {
    previousSampleRef.current = null;
    previousAudioSamplesRef.current.clear();
    framePacingRef.current = {
      intervalCursor: 0,
      lastPresentationTime: null,
      lastPresentedFrames: null,
      intervals: [],
      processingDurationCursor: 0,
      processingDurations: [],
    };
    setStats(null);
  }, [videoTrackKey]);

  useEffect(() => {
    if (!enabled) {
      setStats(null);
      return;
    }

    const el = videoRef.current;
    if (!el) return;

    let cancelled = false;
    let callbackHandle: number | null = null;

    const onVideoFrame: VideoFrameRequestCallback = (_now, metadata) => {
      const state = framePacingRef.current;
      const previousPresentationTime = state.lastPresentationTime;
      const previousPresentedFrames = state.lastPresentedFrames;
      if (previousPresentationTime !== null && previousPresentedFrames !== null) {
        const frameDelta = metadata.presentedFrames - previousPresentedFrames;
        const interval = metadata.presentationTime - previousPresentationTime;
        if (frameDelta > 0 && interval > 0 && interval < 1_000) {
          recordFramePacingInterval(state, interval / frameDelta);
        }
      }
      state.lastPresentationTime = metadata.presentationTime;
      state.lastPresentedFrames = metadata.presentedFrames;

      if (metadata.processingDuration !== undefined) {
        recordFrameProcessingDuration(
          state,
          metadata.processingDuration * 1_000,
        );
      }

      if (!cancelled) {
        callbackHandle = el.requestVideoFrameCallback(onVideoFrame);
      }
    };

    callbackHandle = el.requestVideoFrameCallback(onVideoFrame);
    return () => {
      cancelled = true;
      if (callbackHandle !== null) {
        el.cancelVideoFrameCallback(callbackHandle);
      }
    };
  }, [enabled, videoTrackKey, videoRef]);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;

    async function pollStats() {
      const nextStats = await collectVideoDebugStats(
        latestTrackRef.current,
        latestAudioTracksRef.current,
        videoRef.current,
        framePacingSnapshot(framePacingRef.current),
        previousSampleRef,
        previousAudioSamplesRef,
      );
      if (!cancelled) {
        setStats(nextStats);
      }
    }

    void pollStats();
    const interval = window.setInterval(() => void pollStats(), 1_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [enabled, videoTrackKey, audioTrackKey, videoRef]);

  return enabled ? stats : null;
}
