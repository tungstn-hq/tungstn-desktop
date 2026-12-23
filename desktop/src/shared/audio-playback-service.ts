import {
  applyAudioOutputDeviceToAudioContext,
  subscribeAudioOutputDeviceChanges,
} from "@/shared/audio-device-service";

export interface AudioPlaybackRequest {
  id?: string | null;
  source: string;
  volume: number;
  loop?: boolean;
  onEnded?: () => void;
}

function clampVolume(value: number, fallback = 0.7): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function decodeDataUrlToArrayBuffer(source: string): ArrayBuffer {
  const commaIndex = source.indexOf(",");
  if (commaIndex === -1) {
    throw new Error("Invalid audio data URL");
  }
  const metadata = source.slice(5, commaIndex);
  const payload = source.slice(commaIndex + 1);
  if (metadata.split(";").some((part) => part.trim().toLowerCase() === "base64")) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }
  const decoded = decodeURIComponent(payload);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i += 1) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return bytes.buffer;
}

export class AudioPlaybackService {
  private audioContext: AudioContext | null = null;
  private decodedBufferCache = new Map<string, AudioBuffer>();
  private gainNode: GainNode | null = null;
  private sourceNode: AudioBufferSourceNode | null = null;
  private activeId: string | null = null;
  private hasPendingPlay = false;
  private pendingId: string | null = null;
  private onEnded: (() => void) | null = null;
  private generation = 0;
  private unsubscribeOutputDeviceChanges: (() => void) | null = null;

  constructor() {
    this.unsubscribeOutputDeviceChanges = subscribeAudioOutputDeviceChanges((deviceId) => {
      if (!this.audioContext || this.audioContext.state === "closed") return;
      void applyAudioOutputDeviceToAudioContext(this.audioContext, deviceId).catch(
        () => undefined,
      );
    });
  }

  dispose(): void {
    this.generation += 1;
    this.stopActiveSource();
    this.unsubscribeOutputDeviceChanges?.();
    this.unsubscribeOutputDeviceChanges = null;
    this.decodedBufferCache.clear();
  }

  private async ensureContext(): Promise<AudioContext> {
    const AudioContextCtor =
      window.AudioContext ??
      (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextCtor) {
      throw new Error("Web Audio is unavailable");
    }

    if (!this.audioContext || this.audioContext.state === "closed") {
      this.audioContext = new AudioContextCtor();
    }

    if (this.audioContext.state === "suspended") {
      await this.audioContext.resume().catch(() => undefined);
    }

    await applyAudioOutputDeviceToAudioContext(this.audioContext).catch(
      () => undefined,
    );

    return this.audioContext;
  }

  private async getDecodedBuffer(
    context: AudioContext,
    source: string,
  ): Promise<AudioBuffer> {
    const cached = this.decodedBufferCache.get(source);
    if (cached) return cached;

    let arrayBuffer: ArrayBuffer;
    if (source.slice(0, 5).toLowerCase() === "data:") {
      arrayBuffer = decodeDataUrlToArrayBuffer(source);
    } else {
      const response = await fetch(source);
      arrayBuffer = await response.arrayBuffer();
    }
    const decoded = await context.decodeAudioData(arrayBuffer.slice(0));
    this.decodedBufferCache.set(source, decoded);
    return decoded;
  }

  async play(request: AudioPlaybackRequest): Promise<void> {
    const generation = this.generation + 1;
    this.generation = generation;
    this.stopActiveSource();
    this.hasPendingPlay = true;
    this.pendingId = request.id ?? null;

    try {
      const context = await this.ensureContext();
      const decoded = await this.getDecodedBuffer(context, request.source);
      if (generation !== this.generation) return;

      const sourceNode = context.createBufferSource();
      const gainNode = context.createGain();

      sourceNode.buffer = decoded;
      sourceNode.loop = request.loop ?? false;
      gainNode.gain.value = clampVolume(request.volume);

      sourceNode.connect(gainNode);
      gainNode.connect(context.destination);

      this.activeId = request.id ?? null;
      this.onEnded = request.onEnded ?? null;
      sourceNode.onended = () => {
        if (generation !== this.generation) return;
        if (this.sourceNode !== sourceNode) return;
        this.sourceNode.disconnect();
        this.gainNode?.disconnect();
        this.sourceNode = null;
        this.gainNode = null;
        this.activeId = null;
        const onEnded = this.onEnded;
        this.onEnded = null;
        onEnded?.();
      };

      sourceNode.start();

      this.gainNode = gainNode;
      this.sourceNode = sourceNode;
    } finally {
      if (generation === this.generation) {
        this.hasPendingPlay = false;
        this.pendingId = null;
      }
    }
  }

  async stop(): Promise<void> {
    this.generation += 1;
    this.stopActiveSource();
  }

  private stopActiveSource(): void {
    this.hasPendingPlay = false;
    this.pendingId = null;

    if (this.sourceNode) {
      try {
        this.sourceNode.stop();
      } catch {
        // Ignore stop races.
      }
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }

    if (this.gainNode) {
      this.gainNode.disconnect();
      this.gainNode = null;
    }

    this.activeId = null;
    this.onEnded = null;
  }

  isActive(id?: string | null): boolean {
    if (this.sourceNode) {
      if (id === undefined) return true;
      return this.activeId === (id ?? null);
    }
    if (this.hasPendingPlay) {
      if (id === undefined) return true;
      return this.pendingId === (id ?? null);
    }
    return false;
  }
}

let globalAudioPlaybackService: AudioPlaybackService | null = null;

export function getGlobalAudioPlaybackService(): AudioPlaybackService {
  if (!globalAudioPlaybackService) {
    globalAudioPlaybackService = new AudioPlaybackService();
  }
  return globalAudioPlaybackService;
}
