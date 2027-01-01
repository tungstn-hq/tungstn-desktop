import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import {
  fetchMediaBytes,
  mediaDownloadIdentity,
} from "./media-download-service";
import {
  type MediaDownloadController,
  useMediaDownload,
} from "./use-media-download";
import { usePreferredAudioOutput } from "./audio-output";

export interface NativeAudioMessagePlayer {
  audioRef: (element: HTMLAudioElement | null) => void;
  audioUrl: string | null;
  canSeek: boolean;
  currentTime: number;
  download: MediaDownloadController;
  duration: number | null;
  effectiveVolume: number;
  handleEnded: () => void;
  handleLoadedTime: () => void;
  handlePause: () => void;
  handlePlay: () => void;
  handlePlaybackError: () => void;
  handleSeekChange: (values: number[]) => void;
  handleTogglePlayback: () => void;
  handleVolumeButtonClick: (event: MouseEvent<HTMLButtonElement>) => void;
  handleVolumeChange: (values: number[]) => void;
  handleVolumeOpenChange: (nextOpen: boolean) => void;
  isBusy: boolean;
  isPlaying: boolean;
  loadFailed: boolean;
  sliderMax: number;
  sliderValue: number;
  sourceUnavailable: boolean;
  volumeOpen: boolean;
}

function declaredDurationSeconds(durationMs?: number | null): number | null {
  if (!Number.isFinite(durationMs ?? Number.NaN) || durationMs == null || durationMs <= 0) {
    return null;
  }
  return durationMs / 1000;
}

export function useNativeAudioMessagePlayer({
  clientId,
  durationMs,
  filename,
  size,
  sourceJson,
  url,
}: {
  clientId?: string | null;
  durationMs?: number | null;
  filename: string;
  size: number | null;
  sourceJson?: string | null;
  url: string;
}): NativeAudioMessagePlayer {
  const preferredAudioRef = usePreferredAudioOutput<HTMLAudioElement>();
  const audioElementRef = useRef<HTMLAudioElement | null>(null);
  const keepVolumeOpenRef = useRef(false);
  const lastAudibleVolumeRef = useRef(1);
  const fetchRequestRef = useRef(0);
  const objectUrlRef = useRef<string | null>(null);
  const playbackErroredRef = useRef(false);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [pendingPlayback, setPendingPlayback] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const declaredDuration = useMemo(() => declaredDurationSeconds(durationMs), [durationMs]);
  const [duration, setDuration] = useState<number | null>(() => declaredDuration);
  const download = useMediaDownload({ clientId, filename, size, sourceJson, url });
  const localAudioUrl = download.downloadStatus.localUrl;
  const hasPotentialAudioSource = Boolean(sourceJson || url || localAudioUrl);
  const audioSourceIdentity = useMemo(
    () => JSON.stringify([clientId, mediaDownloadIdentity({ filename, size, sourceJson, url })]),
    [clientId, filename, size, sourceJson, url],
  );
  const [stableAudioSource, setStableAudioSource] = useState<{
    identity: string;
    url: string | null;
  }>(() => ({ identity: audioSourceIdentity, url: null }));
  const audioUrl = stableAudioSource.identity === audioSourceIdentity
    ? stableAudioSource.url
    : null;

  useEffect(() => {
    fetchRequestRef.current += 1;
    playbackErroredRef.current = false;
    setIsLoading(false);
    setPendingPlayback(false);
    setObjectUrl(null);
    setStableAudioSource((current) => {
      if (current.identity === audioSourceIdentity) return current;
      return { identity: audioSourceIdentity, url: null };
    });
    return () => {
      fetchRequestRef.current += 1;
    };
  }, [audioSourceIdentity]);

  const audioRef = useCallback((element: HTMLAudioElement | null) => {
    if (audioElementRef.current !== element) {
      playbackErroredRef.current = false;
    }
    audioElementRef.current = element;
    preferredAudioRef(element);
  }, [preferredAudioRef]);

  useEffect(() => (
    () => {
      if (objectUrl && objectUrlRef.current === objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrlRef.current = null;
      }
    }
  ), [objectUrl]);

  useEffect(() => (
    () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    }
  ), []);

  useEffect(() => {
    const audio = audioElementRef.current;
    if (!audio) return;
    audio.volume = volume;
    audio.muted = muted || volume <= 0;
  }, [muted, volume]);

  useEffect(() => {
    playbackErroredRef.current = false;
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(declaredDuration);
    setLoadFailed(false);
  }, [audioUrl, declaredDuration]);

  useEffect(() => {
    if (!localAudioUrl || isPlaying) return;
    setStableAudioSource((current) => {
      if (current.identity !== audioSourceIdentity || current.url === localAudioUrl) {
        return current;
      }
      if (!current.url && !loadFailed) {
        return current;
      }
      return { identity: audioSourceIdentity, url: localAudioUrl };
    });
  }, [audioSourceIdentity, isPlaying, loadFailed, localAudioUrl]);

  const handlePlaybackError = useCallback(() => {
    playbackErroredRef.current = true;
    setIsPlaying(false);
    setPendingPlayback(false);
    setLoadFailed(true);
  }, []);

  const prepareAudioSource = useCallback(async (): Promise<boolean> => {
    if (audioUrl) return true;
    if (!download.statusReady || isLoading) return false;

    const directAudioUrl = localAudioUrl ?? (sourceJson ? null : scopedMediaUrl(clientId, url));
    if (directAudioUrl) {
      setStableAudioSource((current) => {
        if (current.identity === audioSourceIdentity && current.url) return current;
        return { identity: audioSourceIdentity, url: directAudioUrl };
      });
      return true;
    }

    if (!sourceJson) return false;

    const requestId = ++fetchRequestRef.current;
    setIsLoading(true);
    setLoadFailed(false);
    try {
      const response = await fetchMediaBytes({ clientId, sourceJson, url });
      if (fetchRequestRef.current !== requestId) {
        return false;
      }
      const blob = new Blob([response.bytes], { type: response.mimeType });
      const nextObjectUrl = URL.createObjectURL(blob);
      if (objectUrlRef.current && objectUrlRef.current !== nextObjectUrl) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      objectUrlRef.current = nextObjectUrl;
      setObjectUrl(nextObjectUrl);
      setStableAudioSource({ identity: audioSourceIdentity, url: nextObjectUrl });
      return true;
    } catch {
      if (fetchRequestRef.current !== requestId) {
        return false;
      }
      setLoadFailed(true);
      return false;
    } finally {
      if (fetchRequestRef.current === requestId) {
        setIsLoading(false);
      }
    }
  }, [clientId, audioSourceIdentity, audioUrl, download.statusReady, isLoading, localAudioUrl, sourceJson, url]);

  const handleLoadedTime = useCallback(() => {
    const audio = audioElementRef.current;
    if (!audio) return;
    const nextDuration = Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : declaredDuration;
    const nextTime = Number.isFinite(audio.currentTime)
      ? audio.currentTime
      : 0;
    setDuration(nextDuration);
    setCurrentTime(nextTime);
  }, [declaredDuration]);

  const handleTogglePlayback = useCallback(() => {
    const audio = audioElementRef.current;

    if (audioUrl && audio && !audio.paused) {
      audio.pause();
      return;
    }
    if (isLoading || pendingPlayback) return;

    setLoadFailed(false);
    void prepareAudioSource().then((ready) => {
      if (ready) setPendingPlayback(true);
    });
  }, [audioUrl, isLoading, pendingPlayback, prepareAudioSource]);

  useEffect(() => {
    if (!pendingPlayback || !audioUrl) return;
    const audio = audioElementRef.current;
    if (!audio) return;

    setPendingPlayback(false);
    if (audio.error !== null || playbackErroredRef.current) {
      playbackErroredRef.current = false;
      audio.load();
    }
    void audio.play()
      .then(() => {
        playbackErroredRef.current = false;
        setIsPlaying(true);
      })
      .catch(() => {
        setIsPlaying(false);
        setLoadFailed(true);
      });
  }, [audioUrl, pendingPlayback]);

  const seekToTime = useCallback((value: number) => {
    const audio = audioElementRef.current;
    if (!audio || !duration || duration <= 0 || !Number.isFinite(value)) return;
    const clampedTime = Math.min(duration, Math.max(0, value));
    audio.currentTime = clampedTime;
    setCurrentTime(clampedTime);
  }, [duration]);

  const handleSeekChange = useCallback((values: number[]) => {
    seekToTime(values[0] ?? 0);
  }, [seekToTime]);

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

  const canSeek = Boolean(audioUrl && duration && duration > 0);
  const sliderMax = duration ?? 1;
  const sliderValue = canSeek ? Math.min(currentTime, sliderMax) : 0;
  const effectiveVolume = muted || volume <= 0 ? 0 : volume;

  return {
    audioRef,
    audioUrl,
    canSeek,
    currentTime,
    download,
    duration,
    effectiveVolume,
    handleEnded: () => {
      setIsPlaying(false);
      handleLoadedTime();
    },
    handleLoadedTime,
    handlePause: () => setIsPlaying(false),
    handlePlay: () => setIsPlaying(true),
    handlePlaybackError,
    handleSeekChange,
    handleTogglePlayback,
    handleVolumeButtonClick,
    handleVolumeChange,
    handleVolumeOpenChange,
    isBusy: isLoading || pendingPlayback || !download.statusReady,
    isPlaying,
    loadFailed,
    sliderMax,
    sliderValue,
    sourceUnavailable: download.statusReady && !hasPotentialAudioSource,
    volumeOpen,
  };
}
