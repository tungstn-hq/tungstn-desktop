import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import {
  applyAudioOutputDeviceToAudioContext,
  subscribePreferredAudioOutputDeviceChange,
} from "@/shared/audio-device-service";
import { fetchPlayableMediaBytes } from "./media-download-service";
import {
  type MediaDownloadController,
  useMediaDownload,
} from "./use-media-download";
import {
  canUseTrackerPlayback,
  getAudioContextConstructor,
  loadChiptuneModule,
  normalizeTrackerPlaybackPosition,
  trackerRepeatCount,
  type ChiptuneJsPlayer,
  type ChiptuneMetadata,
} from "./tracker-audio-playback";

type TrackerPlaybackState = "idle" | "loading" | "playing" | "paused";

export interface TrackerAudioMessagePlayer {
  canSeek: boolean;
  displayPosition: number;
  download: MediaDownloadController;
  duration: number | null;
  effectiveVolume: number;
  handleSeekChange: (values: number[]) => void;
  handleToggleLoop: () => void;
  handleTogglePlayback: () => void;
  handleVolumeButtonClick: (event: MouseEvent<HTMLButtonElement>) => void;
  handleVolumeChange: (values: number[]) => void;
  handleVolumeOpenChange: (nextOpen: boolean) => void;
  isBusy: boolean;
  isPlaying: boolean;
  loadFailed: boolean;
  loopEnabled: boolean;
  metadata: ChiptuneMetadata | null;
  sliderMax: number;
  sliderValue: number;
  volumeOpen: boolean;
}

export function useTrackerAudioMessagePlayer({
  clientId,
  filename,
  size,
  sourceJson,
  url,
}: {
  clientId?: string | null;
  filename: string;
  size: number | null;
  sourceJson?: string | null;
  url: string;
}): TrackerAudioMessagePlayer {
  const [playbackState, setPlaybackState] = useState<TrackerPlaybackState>("idle");
  const [metadata, setMetadata] = useState<ChiptuneMetadata | null>(null);
  const [position, setPosition] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loopEnabled, setLoopEnabled] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const playerRef = useRef<ChiptuneJsPlayer | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const keepVolumeOpenRef = useRef(false);
  const lastAudibleVolumeRef = useRef(1);
  const mountedRef = useRef(true);
  const download = useMediaDownload({ clientId, filename, size, sourceJson, url });
  const localAudioUrl = download.downloadStatus.localUrl;
  const duration = metadata?.dur ?? null;
  const effectiveVolume = muted || volume <= 0 ? 0 : volume;

  const stopTracker = useCallback(() => {
    const player = playerRef.current;
    playerRef.current = null;
    if (player) {
      try {
        player.stop();
      } catch {
        // The worklet may already be torn down during route changes.
      }
    }

    const context = contextRef.current;
    contextRef.current = null;
    if (context && context.state !== "closed") {
      void context.close().catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopTracker();
    };
  }, [stopTracker]);

  useEffect(() => (
    subscribePreferredAudioOutputDeviceChange((deviceId) => {
      const context = contextRef.current;
      if (!context || context.state === "closed") return;
      void applyAudioOutputDeviceToAudioContext(context, deviceId).catch(() => false);
    })
  ), []);

  useEffect(() => {
    playerRef.current?.setVol(effectiveVolume);
  }, [effectiveVolume]);

  const startPlayback = useCallback(async () => {
    if (playbackState === "loading") return;
    if (!download.statusReady) return;
    if (!canUseTrackerPlayback()) {
      setLoadFailed(true);
      return;
    }

    const AudioContextCtor = getAudioContextConstructor();
    if (!AudioContextCtor) {
      setLoadFailed(true);
      return;
    }

    stopTracker();
    setPlaybackState("loading");
    setLoadFailed(false);
    setPosition(0);

    let context: AudioContext | null = null;
    try {
      const [{ bytes }, chiptuneModule] = await Promise.all([
        fetchPlayableMediaBytes({
          clientId,          localMediaKey: download.mediaKey,
          localUrl: localAudioUrl,
          sourceJson,
          url,
        }),
        loadChiptuneModule(),
      ]);
      context = new AudioContextCtor();
      contextRef.current = context;
      await context.resume().catch(() => undefined);
      await applyAudioOutputDeviceToAudioContext(context).catch(() => false);

      const player = new chiptuneModule.ChiptuneJsPlayer({
        context,
        repeatCount: trackerRepeatCount(loopEnabled),
      });
      playerRef.current = player;

      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          reject(new Error("Tracker player did not initialize"));
        }, 10_000);
        player.onInitialized(() => {
          window.clearTimeout(timeout);
          resolve();
        });
      });

      player.onMetadata((nextMetadata) => {
        if (!mountedRef.current) return;
        setMetadata(nextMetadata);
      });
      player.onProgress((progress) => {
        if (!mountedRef.current) return;
        setPosition(progress.pos ?? player.currentTime ?? 0);
      });
      player.onEnded(() => {
        if (!mountedRef.current) return;
        setPlaybackState("idle");
      });
      player.onError(() => {
        if (!mountedRef.current) return;
        setLoadFailed(true);
        setPlaybackState("idle");
      });

      player.gain.connect(context.destination);
      player.setRepeatCount(trackerRepeatCount(loopEnabled));
      player.setVol(effectiveVolume);
      player.play(bytes);
      if (mountedRef.current) setPlaybackState("playing");
    } catch {
      if (context && contextRef.current !== context && context.state !== "closed") {
        void context.close().catch(() => undefined);
      }
      if (!mountedRef.current) return;
      stopTracker();
      setPlaybackState("idle");
      setLoadFailed(true);
    }
  }, [clientId, download.mediaKey, download.statusReady, effectiveVolume, localAudioUrl, loopEnabled, playbackState, sourceJson, stopTracker, url]);

  const handleTogglePlayback = useCallback(() => {
    const player = playerRef.current;
    const context = contextRef.current;
    if (playbackState === "playing" && player) {
      player.pause();
      setPlaybackState("paused");
      return;
    }
    if (playbackState === "paused" && player) {
      void context?.resume().catch(() => undefined);
      player.unpause();
      setPlaybackState("playing");
      return;
    }
    void startPlayback();
  }, [playbackState, startPlayback]);

  const handleToggleLoop = useCallback(() => {
    if (playbackState === "loading") return;
    setLoopEnabled((current) => {
      const next = !current;
      playerRef.current?.setRepeatCount(trackerRepeatCount(next));
      return next;
    });
  }, [playbackState]);

  const handleVolumeChange = useCallback((values: number[]) => {
    const nextVolume = Math.min(1, Math.max(0, values[0] ?? 0));
    setVolume(nextVolume);
    if (nextVolume > 0) {
      lastAudibleVolumeRef.current = nextVolume;
      setMuted(false);
    } else {
      setMuted(true);
    }
  }, []);

  const handleToggleMute = useCallback(() => {
    setMuted((currentMuted) => {
      if (currentMuted || volume <= 0) {
        setVolume((currentVolume) => {
          if (currentVolume > 0) return currentVolume;
          return lastAudibleVolumeRef.current || 1;
        });
        return false;
      }
      lastAudibleVolumeRef.current = volume;
      return true;
    });
  }, [volume]);

  const handleVolumeOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen && keepVolumeOpenRef.current) {
      keepVolumeOpenRef.current = false;
      setVolumeOpen(true);
      return;
    }
    setVolumeOpen(nextOpen);
  }, []);

  const handleVolumeButtonClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (volumeOpen) {
      keepVolumeOpenRef.current = true;
      window.setTimeout(() => {
        keepVolumeOpenRef.current = false;
      }, 0);
      handleToggleMute();
    }
    setVolumeOpen(true);
  }, [handleToggleMute, volumeOpen]);

  const canSeek = Boolean(duration && duration > 0);
  const displayPosition = canSeek && duration
    ? normalizeTrackerPlaybackPosition(position, duration)
    : position;
  const sliderValue = canSeek ? Math.min(displayPosition, duration ?? 0) : 0;
  const sliderMax = canSeek ? (duration ?? 1) : 1;

  const seekToPosition = useCallback((nextPosition: number) => {
    if (!duration || duration <= 0 || !Number.isFinite(nextPosition)) return;
    const clampedPosition = Math.min(duration, Math.max(0, nextPosition));
    setPosition(clampedPosition);
    playerRef.current?.seek(clampedPosition);
  }, [duration]);

  const handleSeekChange = useCallback((values: number[]) => {
    seekToPosition(values[0] ?? 0);
  }, [seekToPosition]);

  return {
    canSeek,
    displayPosition,
    download,
    duration,
    effectiveVolume,
    handleSeekChange,
    handleToggleLoop,
    handleTogglePlayback,
    handleVolumeButtonClick,
    handleVolumeChange,
    handleVolumeOpenChange,
    isBusy: playbackState === "loading" || !download.statusReady,
    isPlaying: playbackState === "playing",
    loadFailed,
    loopEnabled,
    metadata,
    sliderMax,
    sliderValue,
    volumeOpen,
  };
}
