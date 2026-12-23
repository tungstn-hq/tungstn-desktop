export interface ChiptuneMetadata {
  dur?: number;
  title?: string;
  artist?: string;
  type?: string;
  tracker?: string;
}

interface ChiptuneProgress {
  pos?: number;
}

export interface ChiptuneJsPlayer {
  context: AudioContext;
  gain: GainNode;
  currentTime?: number;
  duration?: number;
  onInitialized(handler: () => void): void;
  onEnded(handler: () => void): void;
  onError(handler: (error: unknown) => void): void;
  onMetadata(handler: (metadata: ChiptuneMetadata) => void): void;
  onProgress(handler: (progress: ChiptuneProgress) => void): void;
  pause(): void;
  play(buffer: ArrayBuffer): void;
  seek(positionSeconds: number): void;
  setRepeatCount(value: number): void;
  setVol(value: number): void;
  stop(): void;
  unpause(): void;
}

type ChiptuneModule = {
  ChiptuneJsPlayer: new (config?: {
    context?: AudioContext;
    repeatCount?: number;
  }) => ChiptuneJsPlayer;
};

let chiptuneModulePromise: Promise<ChiptuneModule> | null = null;

function chiptuneModuleUrl(): string {
  return new URL("chiptune3/chiptune3.js", window.location.href).toString();
}

export function loadChiptuneModule(): Promise<ChiptuneModule> {
  chiptuneModulePromise ??= import(/* @vite-ignore */ chiptuneModuleUrl()) as Promise<ChiptuneModule>;
  return chiptuneModulePromise;
}

export function getAudioContextConstructor(): typeof AudioContext | null {
  return (
    window.AudioContext
    ?? (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    ?? null
  );
}

export function canUseTrackerPlayback(): boolean {
  return Boolean(getAudioContextConstructor() && globalThis.AudioWorkletNode);
}

export function trackerRepeatCount(loopEnabled: boolean): number {
  return loopEnabled ? -1 : 0;
}

export function normalizeTrackerPlaybackPosition(
  position: number,
  duration: number | null | undefined,
): number {
  const safePosition = Number.isFinite(position) ? Math.max(0, position) : 0;
  if (!duration || duration <= 0 || safePosition <= duration) return safePosition;
  return safePosition % duration;
}
