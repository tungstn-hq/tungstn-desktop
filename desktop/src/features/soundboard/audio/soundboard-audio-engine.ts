import {
  readSoundboardAudioBytes,
  type SoundboardAudioSource,
} from "@/core/bridge/soundboard";
import {
  applyAudioOutputDeviceToAudioContext,
  subscribeAudioOutputDeviceChanges,
} from "@/shared/audio-device-service";

export type { SoundboardAudioSource };

export const SOUNDBOARD_MAX_CONCURRENT_PER_SENDER = 1;
export const SOUNDBOARD_FADE_OUT_SECONDS = 0.04;
export const SOUNDBOARD_FADE_TARGET_GAIN = 0.0001;
export const SOUNDBOARD_MAX_PLAYBACK_DURATION_SECONDS = 15.0;
export const SOUNDBOARD_MAX_DECODED_DURATION_SECONDS = 16.0;
export const SOUNDBOARD_STALE_TRIGGER_MS = 3_000;
export const SOUNDBOARD_DECODED_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const SOUNDBOARD_MAX_CONCURRENT_DECODES = 4;
export const SOUNDBOARD_REJECTED_CACHE_MAX_ENTRIES = 256;
export const SOUNDBOARD_TARGET_LUFS = -14;
export const SOUNDBOARD_COMPAT_SAMPLE_RATE = 48_000;
export const SOUNDBOARD_COMPAT_CHANNELS = 2;
export const SOUNDBOARD_COMPAT_MAX_DURATION_SECONDS = 15.0;
export const SOUNDBOARD_COMPAT_MAX_FRAMES =
  SOUNDBOARD_COMPAT_SAMPLE_RATE * SOUNDBOARD_COMPAT_MAX_DURATION_SECONDS;

export interface SoundboardAudioEngineOptions {
  maxDecodedCacheBytes?: number;
  maxDecodedDurationSeconds?: number;
  maxConcurrentDecodes?: number;
  maxPlaybackDurationSeconds?: number;
  staleTriggerMs?: number;
  fadeOutSeconds?: number;
  now?: () => number;
  fetchAudio?: (source: SoundboardAudioSource) => Promise<ArrayBuffer>;
  createAudioContext?: () => AudioContext;
  createOfflineAudioContext?: (
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ) => OfflineAudioContext | null;
  applyOutputDevice?: (
    context: AudioContext,
    deviceId?: string,
  ) => Promise<boolean>;
  subscribeOutputDeviceChanges?: (
    listener: (deviceId: string) => void,
  ) => () => void;
}

export interface SoundboardRemoteTriggerParams {
  playId: string;
  senderUserId: string;
  source: SoundboardAudioSource;
  cacheKey: string;
  volume?: number;
  receivedAtMs: number;
  maxStaleMs?: number | null;
  shouldSuppress?: () => boolean;
  onEnded?: () => void;
}

export type SoundboardTriggerResult =
  | { status: "playing" }
  | { status: "suppressed" }
  | { status: "stale" }
  | { status: "stopped" };

export interface SoundboardPreviewParams {
  cacheKey: string;
  source: SoundboardAudioSource;
  volume?: number;
  previewVolume?: number;
}

export type SoundboardPreviewResult =
  | { status: "playing" }
  | { status: "cancelled" };

export interface SoundboardDecodedCacheStats {
  entries: number;
  bytes: number;
}

interface DecodedSoundCacheEntry {
  buffer: AudioBuffer;
  byteLength: number;
  downwardLufsScale: number;
}

interface ActiveSoundVoice {
  playId: string;
  senderUserId: string;
  sourceNode: AudioBufferSourceNode;
  gainNode: GainNode;
  stopping: boolean;
  cleanedUp: boolean;
  cleanup: () => void;
}

interface InFlightRemotePlay {
  playId: string;
  senderUserId: string;
  cancelled: boolean;
}

function clampUnit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function decodedBufferByteLength(buffer: AudioBuffer): number {
  const frames =
    Number.isFinite(buffer.length) && buffer.length > 0 ? buffer.length : 0;
  const channels =
    Number.isFinite(buffer.numberOfChannels) && buffer.numberOfChannels > 0
      ? buffer.numberOfChannels
      : 1;
  return frames * channels * 4;
}

export function soundboardDecodedCacheKey(
  clientId: string,
  mxc: string,
  sha256?: string | null,
  roomId?: string | null,
): string {
  const base = `${clientId}::${mxc}::${sha256?.trim() ?? ""}`;
  const trimmedRoomId = roomId?.trim();
  return trimmedRoomId ? `${base}::${trimmedRoomId}` : base;
}

export function computeDownwardLufsScale(buffer: AudioBuffer): number {
  const channels = buffer.numberOfChannels;
  const frameCount = buffer.length;
  if (channels <= 0 || frameCount <= 0) {
    return 1.0;
  }

  let sumSquares = 0;
  let totalSamples = 0;
  for (let channel = 0; channel < channels; channel += 1) {
    const channelData = buffer.getChannelData(channel);
    const sampleCount = Math.min(channelData.length, frameCount);
    for (let index = 0; index < sampleCount; index += 1) {
      const sample = channelData[index];
      if (sample === undefined || !Number.isFinite(sample)) {
        continue;
      }
      sumSquares += sample * sample;
      totalSamples += 1;
    }
  }

  if (totalSamples === 0 || sumSquares <= 0) {
    return 1.0;
  }

  const rms = Math.sqrt(sumSquares / totalSamples);
  if (!Number.isFinite(rms) || rms <= 0) {
    return 1.0;
  }

  const estimatedLufs = 20 * Math.log10(rms) - 0.691;
  if (!Number.isFinite(estimatedLufs) || estimatedLufs <= SOUNDBOARD_TARGET_LUFS) {
    return 1.0;
  }

  const scale = Math.pow(10, (SOUNDBOARD_TARGET_LUFS - estimatedLufs) / 20);
  if (!Number.isFinite(scale) || scale <= 0) {
    return 1.0;
  }
  return Math.min(1.0, scale);
}

function defaultCreateAudioContext(): AudioContext {
  const AudioContextCtor =
    window.AudioContext ??
    (window as typeof window & { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioContextCtor) {
    throw new Error("Web Audio is unavailable");
  }
  return new AudioContextCtor();
}

function defaultCreateOfflineAudioContext(
  numberOfChannels: number,
  length: number,
  sampleRate: number,
): OfflineAudioContext | null {
  if (typeof window === "undefined") {
    return null;
  }
  const OfflineCtor =
    window.OfflineAudioContext ??
    (
      window as typeof window & {
        webkitOfflineAudioContext?: typeof OfflineAudioContext;
      }
    ).webkitOfflineAudioContext;
  if (!OfflineCtor) {
    return null;
  }
  return new OfflineCtor(numberOfChannels, length, sampleRate);
}

/** Convert a rendered Web Audio `AudioBuffer` into clamped little-endian interleaved stereo `i16` PCM bytes. */
export function interleaveAudioBufferToStereoI16Bytes(
  buffer: AudioBuffer,
  maxFrames: number = SOUNDBOARD_COMPAT_MAX_FRAMES,
): Uint8Array {
  const frameCount = Math.min(
    Math.max(0, Math.floor(buffer.length)),
    Math.max(0, Math.floor(maxFrames)),
  );
  if (frameCount <= 0 || buffer.numberOfChannels <= 0) {
    return new Uint8Array(0);
  }
  const left = buffer.getChannelData(0);
  const right =
    buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  const bytes = new Uint8Array(frameCount * SOUNDBOARD_COMPAT_CHANNELS * 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const rawL = left[frame] ?? 0;
    const rawR = right[frame] ?? 0;
    const clampedL = Number.isFinite(rawL) ? Math.max(-1, Math.min(1, rawL)) : 0;
    const clampedR = Number.isFinite(rawR) ? Math.max(-1, Math.min(1, rawR)) : 0;
    const sampleL =
      clampedL < 0 ? Math.round(clampedL * 32768) : Math.round(clampedL * 32767);
    const sampleR =
      clampedR < 0 ? Math.round(clampedR * 32768) : Math.round(clampedR * 32767);
    const offset = frame * 4;
    view.setInt16(offset, Math.max(-32768, Math.min(32767, sampleL)), true);
    view.setInt16(offset + 2, Math.max(-32768, Math.min(32767, sampleR)), true);
  }
  return bytes;
}

/** Encode arbitrary binary bytes into standard base64 without blowing the JS argument stack. */
export function encodeBytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export class SoundboardAudioEngine {
  private readonly maxDecodedCacheBytes: number;
  private readonly maxDecodedDurationSeconds: number;
  private readonly maxConcurrentDecodes: number;
  private readonly maxPlaybackDurationSeconds: number;
  private readonly staleTriggerMs: number;
  private readonly fadeOutSeconds: number;
  private readonly now: () => number;
  private readonly fetchAudio: (
    source: SoundboardAudioSource,
  ) => Promise<ArrayBuffer>;
  private readonly createAudioContext: () => AudioContext;
  private readonly createOfflineAudioContext: (
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ) => OfflineAudioContext | null;
  private readonly applyOutputDevice: (
    context: AudioContext,
    deviceId?: string,
  ) => Promise<boolean>;
  private readonly subscribeOutputDeviceChanges: (
    listener: (deviceId: string) => void,
  ) => () => void;

  private audioContext: AudioContext | null = null;
  private sinkInitPromise: Promise<void> | null = null;
  private masterGainNode: GainNode | null = null;
  private compressorNode: DynamicsCompressorNode | null = null;
  private unsubscribeOutputDeviceChanges: (() => void) | null = null;

  private readonly decodedCache = new Map<string, DecodedSoundCacheEntry>();
  private decodedCacheBytes = 0;
  private readonly rejectedCacheKeys = new Set<string>();
  private readonly inFlightDecodes = new Map<
    string,
    Promise<DecodedSoundCacheEntry>
  >();

  private readonly activeVoices = new Map<string, ActiveSoundVoice>();
  private readonly inFlightRemotePlays = new Map<string, InFlightRemotePlay>();
  private activePreview: ActiveSoundVoice | null = null;
  private previewGeneration = 0;
  private stopAllGeneration = 0;

  private masterVolume = 1.0;
  private muted = false;
  private disposed = false;

  constructor(options: SoundboardAudioEngineOptions = {}) {
    this.maxDecodedCacheBytes =
      options.maxDecodedCacheBytes ?? SOUNDBOARD_DECODED_CACHE_MAX_BYTES;
    this.maxDecodedDurationSeconds =
      options.maxDecodedDurationSeconds ?? SOUNDBOARD_MAX_DECODED_DURATION_SECONDS;
    this.maxConcurrentDecodes = Math.max(
      1,
      Math.floor(options.maxConcurrentDecodes ?? SOUNDBOARD_MAX_CONCURRENT_DECODES),
    );
    this.maxPlaybackDurationSeconds =
      options.maxPlaybackDurationSeconds ??
      SOUNDBOARD_MAX_PLAYBACK_DURATION_SECONDS;
    this.staleTriggerMs = options.staleTriggerMs ?? SOUNDBOARD_STALE_TRIGGER_MS;
    this.fadeOutSeconds = options.fadeOutSeconds ?? SOUNDBOARD_FADE_OUT_SECONDS;
    this.now = options.now ?? (() => Date.now());
    this.fetchAudio = options.fetchAudio ?? readSoundboardAudioBytes;
    this.createAudioContext =
      options.createAudioContext ?? defaultCreateAudioContext;
    this.createOfflineAudioContext =
      options.createOfflineAudioContext ?? defaultCreateOfflineAudioContext;
    this.applyOutputDevice =
      options.applyOutputDevice ?? applyAudioOutputDeviceToAudioContext;
    this.subscribeOutputDeviceChanges =
      options.subscribeOutputDeviceChanges ?? subscribeAudioOutputDeviceChanges;
  }

  setMasterVolume(volume01: number): void {
    this.masterVolume = clampUnit(volume01, this.masterVolume);
    this.syncMasterGain();
  }

  getMasterVolume(): number {
    return this.masterVolume;
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.syncMasterGain();
  }

  isMuted(): boolean {
    return this.muted;
  }

  getActiveVoiceCount(): number {
    return this.activeVoices.size;
  }

  hasCachedDecoded(cacheKey: string): boolean {
    return this.decodedCache.has(cacheKey);
  }

  getDecodedCacheStats(): SoundboardDecodedCacheStats {
    return {
      entries: this.decodedCache.size,
      bytes: this.decodedCacheBytes,
    };
  }

  clearCache(): void {
    this.decodedCache.clear();
    this.decodedCacheBytes = 0;
    this.rejectedCacheKeys.clear();
    this.inFlightDecodes.clear();
  }

  clearCacheByPrefix(prefix: string): void {
    if (!prefix) return;
    for (const [key, entry] of this.decodedCache.entries()) {
      if (key.startsWith(prefix)) {
        this.decodedCache.delete(key);
        this.decodedCacheBytes = Math.max(0, this.decodedCacheBytes - entry.byteLength);
      }
    }
    for (const key of this.rejectedCacheKeys) {
      if (key.startsWith(prefix)) {
        this.rejectedCacheKeys.delete(key);
      }
    }
    for (const key of this.inFlightDecodes.keys()) {
      if (key.startsWith(prefix)) {
        this.inFlightDecodes.delete(key);
      }
    }
  }

  async playRemoteTrigger(
    params: SoundboardRemoteTriggerParams,
  ): Promise<SoundboardTriggerResult> {
    if (this.disposed) {
      return { status: "stopped" };
    }

    const existingVoice = this.activeVoices.get(params.playId);
    if (existingVoice && existingVoice.senderUserId !== params.senderUserId) {
      return { status: "suppressed" };
    }
    const priorInFlight = this.inFlightRemotePlays.get(params.playId);
    if (priorInFlight && priorInFlight.senderUserId !== params.senderUserId) {
      return { status: "suppressed" };
    }

    const maxStaleMs =
      params.maxStaleMs === undefined ? this.staleTriggerMs : params.maxStaleMs;
    const isStaleAtEntry =
      maxStaleMs !== null && this.now() - params.receivedAtMs > maxStaleMs;

    if (this.isRemotePlaybackSuppressed(params.shouldSuppress)) {
      if (!isStaleAtEntry) {
        this.stopSender(params.senderUserId);
      }
      return { status: "suppressed" };
    }
    if (isStaleAtEntry) {
      return { status: "stale" };
    }

    // Cut off any active or pending playback for this participant without touching other
    // participants so every participant only ever has 1 file playing at a time and a slow
    // earlier decode can never supersede a newer trigger.
    this.stopSender(params.senderUserId);

    const startStopAllGeneration = this.stopAllGeneration;
    const inFlightState: InFlightRemotePlay = {
      playId: params.playId,
      senderUserId: params.senderUserId,
      cancelled: false,
    };
    this.inFlightRemotePlays.set(params.playId, inFlightState);

    try {
      const entry = await this.getOrDecodeAudio(params.cacheKey, params.source);

      if (
        this.disposed
        || inFlightState.cancelled
        || startStopAllGeneration !== this.stopAllGeneration
      ) {
        return { status: "stopped" };
      }

      if (maxStaleMs !== null && this.now() - params.receivedAtMs > maxStaleMs) {
        return { status: "stale" };
      }

      if (this.isRemotePlaybackSuppressed(params.shouldSuppress)) {
        return { status: "suppressed" };
      }

      const context = await this.ensureContext();
      if (
        this.disposed
        || inFlightState.cancelled
        || startStopAllGeneration !== this.stopAllGeneration
      ) {
        return { status: "stopped" };
      }

      if (maxStaleMs !== null && this.now() - params.receivedAtMs > maxStaleMs) {
        return { status: "stale" };
      }

      if (this.isRemotePlaybackSuppressed(params.shouldSuppress)) {
        return { status: "suppressed" };
      }

      const started = this.startRemoteVoice(
        context,
        params.playId,
        params.senderUserId,
        entry,
        clampUnit(params.volume ?? 1.0, 1.0),
        params.onEnded,
      );
      return started ? { status: "playing" } : { status: "suppressed" };
    } catch (error) {
      if (
        this.disposed
        || inFlightState.cancelled
        || startStopAllGeneration !== this.stopAllGeneration
      ) {
        return { status: "stopped" };
      }
      throw error;
    } finally {
      if (this.inFlightRemotePlays.get(params.playId) === inFlightState) {
        this.inFlightRemotePlays.delete(params.playId);
      }
    }
  }

  async predecode(
    cacheKey: string,
    source: SoundboardAudioSource,
    options?: { shouldSuppress?: () => boolean },
  ): Promise<boolean> {
    if (this.disposed) return false;
    if (this.isRemotePlaybackSuppressed(options?.shouldSuppress)) return false;
    if (this.decodedCache.has(cacheKey)) return true;

    try {
      await this.getOrDecodeAudio(cacheKey, source);
      return this.decodedCache.has(cacheKey);
    } catch (error) {
      console.warn("[soundboard-audio] Pre-decode warmup failed", {
        cacheKey,
        error,
      });
      return false;
    }
  }

  /**
   * Resample a soundboard clip to bounded 48 kHz stereo `i16` PCM via `OfflineAudioContext`
   * (applying clip attenuation, downward LUFS scaling, and limiting) for optional legacy
   * Element Call compatibility streaming. Returns `null` cleanly if `OfflineAudioContext`
   * is unavailable so the primary MSC4577 trigger always succeeds.
   */
  async renderCompatPcm48kStereoI16(
    source: SoundboardAudioSource,
    cacheKey: string,
    clipVolume = 1.0,
  ): Promise<Uint8Array | null> {
    if (this.disposed) return null;
    const entry = await this.getOrDecodeAudio(cacheKey, source);
    if (this.disposed) return null;

    const rawDuration =
      Number.isFinite(entry.buffer.duration) && entry.buffer.duration > 0
        ? entry.buffer.duration
        : entry.buffer.sampleRate > 0
          ? entry.buffer.length / entry.buffer.sampleRate
          : 0;
    const cappedDuration = Math.min(
      rawDuration,
      this.maxPlaybackDurationSeconds,
      SOUNDBOARD_COMPAT_MAX_DURATION_SECONDS,
    );
    const targetFrames = Math.min(
      SOUNDBOARD_COMPAT_MAX_FRAMES,
      Math.max(0, Math.ceil(cappedDuration * SOUNDBOARD_COMPAT_SAMPLE_RATE)),
    );
    if (targetFrames <= 0) {
      return null;
    }

    const offlineContext = this.createOfflineAudioContext(
      SOUNDBOARD_COMPAT_CHANNELS,
      targetFrames,
      SOUNDBOARD_COMPAT_SAMPLE_RATE,
    );
    if (!offlineContext) {
      return null;
    }

    const sourceNode = offlineContext.createBufferSource();
    const gainNode = offlineContext.createGain();
    const compressorNode = offlineContext.createDynamicsCompressor();
    compressorNode.threshold.value = -6;
    compressorNode.knee.value = 6;
    compressorNode.ratio.value = 12;
    compressorNode.attack.value = 0.003;
    compressorNode.release.value = 0.15;

    sourceNode.buffer = entry.buffer;
    gainNode.gain.value = clampUnit(clipVolume, 1.0) * entry.downwardLufsScale;

    sourceNode.connect(gainNode);
    gainNode.connect(compressorNode);
    compressorNode.connect(offlineContext.destination);

    sourceNode.start(0);
    sourceNode.stop(cappedDuration);

    const rendered = await offlineContext.startRendering();
    if (this.disposed) return null;
    const bytes = interleaveAudioBufferToStereoI16Bytes(
      rendered,
      SOUNDBOARD_COMPAT_MAX_FRAMES,
    );
    return bytes.byteLength > 0 ? bytes : null;
  }

  async previewSound(
    params: SoundboardPreviewParams,
  ): Promise<SoundboardPreviewResult> {
    if (this.disposed) {
      return { status: "cancelled" };
    }
    this.stopPreview();
    const generation = this.previewGeneration;

    const entry = await this.getOrDecodeAudio(params.cacheKey, params.source);
    if (this.disposed || generation !== this.previewGeneration) {
      return { status: "cancelled" };
    }

    const context = await this.ensureContext();
    if (this.disposed || generation !== this.previewGeneration) {
      return { status: "cancelled" };
    }

    const masterGainNode = this.masterGainNode;
    const compressorNode = this.compressorNode;
    if (!masterGainNode || !compressorNode) {
      return { status: "cancelled" };
    }

    const sourceNode = context.createBufferSource();
    const gainNode = context.createGain();
    const clipVolume = clampUnit(params.volume ?? 1.0, 1.0);

    sourceNode.buffer = entry.buffer;
    if (params.previewVolume !== undefined) {
      gainNode.gain.value =
        clipVolume *
        entry.downwardLufsScale *
        clampUnit(params.previewVolume, 1.0);
      sourceNode.connect(gainNode);
      gainNode.connect(compressorNode);
    } else {
      gainNode.gain.value = clipVolume * entry.downwardLufsScale;
      sourceNode.connect(gainNode);
      gainNode.connect(masterGainNode);
    }

    const voice = this.createVoice(
      `preview:${generation}`,
      "__preview__",
      sourceNode,
      gainNode,
      () => {
        if (this.activePreview === voice) {
          this.activePreview = null;
        }
      },
    );
    this.activePreview = voice;

    this.schedulePlaybackStartAndHardStop(context, sourceNode, entry.buffer);
    return { status: "playing" };
  }

  stopPreview(): void {
    this.previewGeneration += 1;
    const preview = this.activePreview;
    if (!preview) return;
    this.activePreview = null;
    this.stopOrFadeVoice(preview);
  }

  stopPlay(playId: string): void {
    const inFlight = this.inFlightRemotePlays.get(playId);
    if (inFlight) {
      inFlight.cancelled = true;
    }
    const voice = this.activeVoices.get(playId);
    if (!voice) return;
    this.activeVoices.delete(playId);
    this.stopOrFadeVoice(voice);
  }

  stopSender(senderUserId: string): void {
    for (const inFlight of this.inFlightRemotePlays.values()) {
      if (inFlight.senderUserId === senderUserId) {
        inFlight.cancelled = true;
      }
    }

    const voicesToStop: ActiveSoundVoice[] = [];
    for (const [playId, voice] of this.activeVoices.entries()) {
      if (voice.senderUserId === senderUserId) {
        this.activeVoices.delete(playId);
        voicesToStop.push(voice);
      }
    }

    for (const voice of voicesToStop) {
      this.stopOrFadeVoice(voice);
    }
  }

  stopAll(): void {
    this.stopAllGeneration += 1;
    this.previewGeneration += 1;

    for (const inFlight of this.inFlightRemotePlays.values()) {
      inFlight.cancelled = true;
    }

    const voicesToStop = Array.from(this.activeVoices.values());
    this.activeVoices.clear();
    for (const voice of voicesToStop) {
      this.stopOrFadeVoice(voice);
    }

    this.stopPreview();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAll();
    this.unsubscribeOutputDeviceChanges?.();
    this.unsubscribeOutputDeviceChanges = null;
    this.decodedCache.clear();
    this.decodedCacheBytes = 0;
    this.rejectedCacheKeys.clear();
    this.inFlightDecodes.clear();
    this.inFlightRemotePlays.clear();

    const context = this.audioContext;
    this.audioContext = null;
    this.sinkInitPromise = null;
    this.masterGainNode = null;
    this.compressorNode = null;
    if (
      context
      && context.state !== "closed"
      && typeof context.close === "function"
    ) {
      void context.close().catch(() => undefined);
    }
  }

  private effectiveMasterGain(): number {
    return this.muted ? 0 : this.masterVolume;
  }

  private syncMasterGain(): void {
    if (!this.masterGainNode) return;
    this.masterGainNode.gain.value = this.effectiveMasterGain();
  }

  private isRemotePlaybackSuppressed(shouldSuppress?: () => boolean): boolean {
    if (this.muted || this.masterVolume <= 0) {
      return true;
    }
    return shouldSuppress?.() === true;
  }

  private ensureAudioGraph(): AudioContext {
    if (this.audioContext && this.audioContext.state !== "closed") {
      return this.audioContext;
    }

    const context = this.createAudioContext();
    const compressorNode = context.createDynamicsCompressor();
    compressorNode.threshold.value = -6;
    compressorNode.knee.value = 6;
    compressorNode.ratio.value = 12;
    compressorNode.attack.value = 0.003;
    compressorNode.release.value = 0.15;

    const masterGainNode = context.createGain();
    masterGainNode.gain.value = this.effectiveMasterGain();

    masterGainNode.connect(compressorNode);
    compressorNode.connect(context.destination);

    this.audioContext = context;
    this.compressorNode = compressorNode;
    this.masterGainNode = masterGainNode;

    if (!this.unsubscribeOutputDeviceChanges && !this.disposed) {
      this.unsubscribeOutputDeviceChanges = this.subscribeOutputDeviceChanges(
        (deviceId) => {
          if (
            this.disposed
            || !this.audioContext
            || this.audioContext.state === "closed"
          ) {
            return;
          }
          void this.applyOutputDevice(this.audioContext, deviceId).catch(
            (error) => {
              console.debug(
                "[soundboard-audio] Failed to re-apply audio output sink",
                error,
              );
            },
          );
        },
      );
    }

    const sinkPromise = this.applyOutputDevice(context)
      .then(() => undefined)
      .catch((error) => {
        console.debug(
          "[soundboard-audio] Failed to apply initial audio output sink",
          error,
        );
      })
      .finally(() => {
        if (this.sinkInitPromise === sinkPromise) {
          this.sinkInitPromise = null;
        }
      });

    this.sinkInitPromise = sinkPromise;
    return context;
  }

  private async ensureContext(): Promise<AudioContext> {
    const context = this.ensureAudioGraph();
    if (this.sinkInitPromise) {
      await this.sinkInitPromise;
    }
    if (context.state === "suspended") {
      await context.resume().catch(() => undefined);
    }
    return context;
  }

  private getCachedDecoded(cacheKey: string): DecodedSoundCacheEntry | null {
    const existing = this.decodedCache.get(cacheKey);
    if (!existing) return null;
    this.decodedCache.delete(cacheKey);
    this.decodedCache.set(cacheKey, existing);
    return existing;
  }

  private setCachedDecoded(
    cacheKey: string,
    entry: DecodedSoundCacheEntry,
  ): void {
    const existing = this.decodedCache.get(cacheKey);
    if (existing) {
      this.decodedCacheBytes -= existing.byteLength;
      this.decodedCache.delete(cacheKey);
    }
    if (entry.byteLength > this.maxDecodedCacheBytes) {
      return;
    }
    while (
      this.decodedCache.size > 0
      && this.decodedCacheBytes + entry.byteLength > this.maxDecodedCacheBytes
    ) {
      const oldest = this.decodedCache.entries().next().value;
      if (!oldest) break;
      const [oldestKey, oldestEntry] = oldest;
      this.decodedCache.delete(oldestKey);
      this.decodedCacheBytes -= oldestEntry.byteLength;
    }
    this.decodedCache.set(cacheKey, entry);
    this.decodedCacheBytes += entry.byteLength;
  }

  private rememberRejectedCacheKey(cacheKey: string): void {
    if (this.disposed) return;
    this.rejectedCacheKeys.delete(cacheKey);
    this.rejectedCacheKeys.add(cacheKey);
    while (this.rejectedCacheKeys.size > SOUNDBOARD_REJECTED_CACHE_MAX_ENTRIES) {
      const oldest = this.rejectedCacheKeys.values().next().value;
      if (oldest === undefined) break;
      this.rejectedCacheKeys.delete(oldest);
    }
  }

  private isRejectedCacheKey(cacheKey: string): boolean {
    if (!this.rejectedCacheKeys.has(cacheKey)) {
      return false;
    }
    this.rejectedCacheKeys.delete(cacheKey);
    this.rejectedCacheKeys.add(cacheKey);
    return true;
  }

  private async getOrDecodeAudio(
    cacheKey: string,
    source: SoundboardAudioSource,
  ): Promise<DecodedSoundCacheEntry> {
    if (this.isRejectedCacheKey(cacheKey)) {
      throw new Error("Soundboard audio clip exceeds decoded safety limits");
    }

    const cached = this.getCachedDecoded(cacheKey);
    if (cached) {
      return cached;
    }

    const inFlight = this.inFlightDecodes.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    if (this.inFlightDecodes.size >= this.maxConcurrentDecodes) {
      throw new Error("Too many concurrent soundboard audio decodes in flight");
    }

    let decodePromise: Promise<DecodedSoundCacheEntry> | null = null;
    decodePromise = (async () => {
      const context = this.ensureAudioGraph();
      const rawBytes = await this.fetchAudio(source);
      const buffer = await context.decodeAudioData(rawBytes.slice(0));
      const byteLength = decodedBufferByteLength(buffer);
      const duration = Number.isFinite(buffer.duration) ? buffer.duration : Infinity;
      if (
        byteLength > this.maxDecodedCacheBytes
        || duration > this.maxDecodedDurationSeconds
      ) {
        this.rememberRejectedCacheKey(cacheKey);
        throw new Error("Soundboard audio clip exceeds decoded safety limits");
      }
      const entry: DecodedSoundCacheEntry = {
        buffer,
        byteLength,
        downwardLufsScale: computeDownwardLufsScale(buffer),
      };
      if (!this.disposed && this.inFlightDecodes.get(cacheKey) === decodePromise) {
        this.setCachedDecoded(cacheKey, entry);
      }
      return entry;
    })();

    this.inFlightDecodes.set(cacheKey, decodePromise);
    try {
      return await decodePromise;
    } finally {
      if (this.inFlightDecodes.get(cacheKey) === decodePromise) {
        this.inFlightDecodes.delete(cacheKey);
      }
    }
  }

  private startRemoteVoice(
    context: AudioContext,
    playId: string,
    senderUserId: string,
    entry: DecodedSoundCacheEntry,
    clipVolume: number,
    onEnded?: () => void,
  ): boolean {
    const masterGainNode = this.masterGainNode;
    if (!masterGainNode) return false;

    const existingSamePlay = this.activeVoices.get(playId);
    if (existingSamePlay && existingSamePlay.senderUserId !== senderUserId) {
      return false;
    }

    this.evictSenderVoices(senderUserId, context);

    const sourceNode = context.createBufferSource();
    const gainNode = context.createGain();

    sourceNode.buffer = entry.buffer;
    gainNode.gain.value = clipVolume * entry.downwardLufsScale;

    sourceNode.connect(gainNode);
    gainNode.connect(masterGainNode);

    const voice = this.createVoice(
      playId,
      senderUserId,
      sourceNode,
      gainNode,
      () => {
        if (this.activeVoices.get(playId) === voice) {
          this.activeVoices.delete(playId);
        }
        onEnded?.();
      },
    );

    this.activeVoices.set(playId, voice);
    this.schedulePlaybackStartAndHardStop(context, sourceNode, entry.buffer);
    return true;
  }

  private createVoice(
    playId: string,
    senderUserId: string,
    sourceNode: AudioBufferSourceNode,
    gainNode: GainNode,
    onCleanup: () => void,
  ): ActiveSoundVoice {
    const voice: ActiveSoundVoice = {
      playId,
      senderUserId,
      sourceNode,
      gainNode,
      stopping: false,
      cleanedUp: false,
      cleanup: () => {
        if (voice.cleanedUp) return;
        voice.cleanedUp = true;
        onCleanup();
        try {
          sourceNode.disconnect();
        } catch {
          // Ignore disconnect races.
        }
        try {
          gainNode.disconnect();
        } catch {
          // Ignore disconnect races.
        }
      },
    };
    sourceNode.onended = voice.cleanup;
    return voice;
  }

  private stopOrFadeVoice(voice: ActiveSoundVoice): void {
    if (this.audioContext && this.audioContext.state !== "closed") {
      this.fadeOutVoice(voice, this.audioContext);
    } else {
      voice.cleanup();
    }
  }

  private evictSenderVoices(senderUserId: string, context: AudioContext): void {
    const voicesToStop: ActiveSoundVoice[] = [];
    for (const [activePlayId, voice] of this.activeVoices.entries()) {
      if (voice.senderUserId === senderUserId) {
        this.activeVoices.delete(activePlayId);
        voicesToStop.push(voice);
      }
    }
    for (const voice of voicesToStop) {
      this.fadeOutVoice(voice, context);
    }
  }

  private schedulePlaybackStartAndHardStop(
    context: AudioContext,
    sourceNode: AudioBufferSourceNode,
    buffer: AudioBuffer,
  ): void {
    const now = context.currentTime;
    const rawDuration =
      Number.isFinite(buffer.duration) && buffer.duration >= 0
        ? buffer.duration
        : this.maxPlaybackDurationSeconds;
    const playDuration = Math.min(rawDuration, this.maxPlaybackDurationSeconds);
    sourceNode.start(now);
    sourceNode.stop(now + playDuration);
  }

  private fadeOutVoice(voice: ActiveSoundVoice, context: AudioContext): void {
    if (voice.stopping) return;
    voice.stopping = true;
    const now = context.currentTime;
    const fadeEnd = now + this.fadeOutSeconds;

    try {
      const gainParam = voice.gainNode.gain;
      const currentGain = Number.isFinite(gainParam.value) ? gainParam.value : 0;
      gainParam.cancelScheduledValues(now);
      gainParam.setValueAtTime(currentGain, now);
      gainParam.linearRampToValueAtTime(SOUNDBOARD_FADE_TARGET_GAIN, fadeEnd);
    } catch {
      // Ignore AudioParam scheduling races on closed/mocked contexts.
    }

    try {
      voice.sourceNode.stop(fadeEnd);
    } catch {
      voice.cleanup();
    }
  }
}

export const soundboardAudioEngine = new SoundboardAudioEngine();

export function getSoundboardAudioEngine(): SoundboardAudioEngine {
  return soundboardAudioEngine;
}
