export const MAX_UPLOAD_BYTES = 524_288;
export const MAX_AUDIO_INPUT_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_UPLOAD_DURATION_SEC = 5.2;
export const TRIM_WINDOW_MAX_SEC = 5.0;
export const MIN_TRIM_WINDOW_SEC = 0.1;
export const UPLOAD_TARGET_LUFS = -14;
export const UPLOAD_PEAK_CEILING_DBFS = -1;
export const UPLOAD_PEAK_CEILING_LINEAR = Math.pow(
  10,
  UPLOAD_PEAK_CEILING_DBFS / 20,
);
export const SOUNDBOARD_STATE_MAX_BYTES = 49_152;
export const SOUNDBOARD_SHORTCODE_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
export const SOUNDBOARD_UPLOAD_ACCEPT =
  ".ogg,.opus,.webm,.mp3,.wav,.flac,.m4a,.mp4,audio/*";

export interface SlicedAudioResult {
  samples: Float32Array[];
  sampleRate: number;
  durationMs: number;
}

export interface EncodedUploadAudio {
  bytes: Uint8Array;
  mimeType: string;
  sampleRate: number;
  channels: number;
  durationMs: number;
}

export function slugifySoundboardShortcode(input: string): string {
  const withoutExt = input.replace(/\.[^/.]+$/, "");
  const slug = withoutExt
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 64);
  return slug || "sound";
}

export function displayNameFromFilename(filename: string): string {
  const withoutExt = filename.replace(/\.[^/.]+$/, "");
  const cleaned = withoutExt
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32)
    .trim();
  if (cleaned.length >= 2) return cleaned;
  return "New Sound";
}

export function extractWaveformPeaks(
  buffer: AudioBuffer,
  bucketCount = 64,
): number[] {
  const safeBuckets = Math.max(1, Math.floor(bucketCount));
  const frameCount = buffer.length;
  const channelCount = buffer.numberOfChannels;
  if (frameCount <= 0 || channelCount <= 0) {
    return Array.from({ length: safeBuckets }, () => 0);
  }

  const channelData: Float32Array[] = [];
  for (let ch = 0; ch < channelCount; ch += 1) {
    channelData.push(buffer.getChannelData(ch));
  }

  const rawPeaks = new Array<number>(safeBuckets).fill(0);
  let maxPeak = 0;

  for (let bucket = 0; bucket < safeBuckets; bucket += 1) {
    const startFrame = Math.floor((bucket * frameCount) / safeBuckets);
    const endFrame = Math.max(
      startFrame + 1,
      Math.floor(((bucket + 1) * frameCount) / safeBuckets),
    );
    const clampedEnd = Math.min(frameCount, endFrame);
    const stride = Math.max(1, Math.floor((clampedEnd - startFrame) / 64));
    let bucketPeak = 0;

    for (let ch = 0; ch < channelCount; ch += 1) {
      const data = channelData[ch];
      if (!data) continue;
      for (let i = startFrame; i < clampedEnd; i += stride) {
        const sample = data[i];
        if (sample === undefined || !Number.isFinite(sample)) continue;
        const magnitude = Math.abs(sample);
        if (magnitude > bucketPeak) {
          bucketPeak = magnitude;
        }
      }
    }

    rawPeaks[bucket] = bucketPeak;
    if (bucketPeak > maxPeak) {
      maxPeak = bucketPeak;
    }
  }

  if (maxPeak <= 0) {
    return rawPeaks;
  }

  return rawPeaks.map((peak) => Math.min(1, Math.max(0, peak / maxPeak)));
}

export function sliceAndNormalizeAudioBuffer(
  buffer: AudioBuffer,
  startSec: number,
  endSec: number,
  normalizeLufs14: boolean,
  maxWindowSec = TRIM_WINDOW_MAX_SEC,
): SlicedAudioResult {
  const sampleRate = buffer.sampleRate > 0 ? buffer.sampleRate : 48_000;
  const safeMaxWindowSec =
    Number.isFinite(maxWindowSec) && maxWindowSec > 0
      ? maxWindowSec
      : TRIM_WINDOW_MAX_SEC;
  const totalDurationSec =
    buffer.duration > 0 ? buffer.duration : buffer.length / sampleRate;
  const safeStartSec = Number.isFinite(startSec)
    ? Math.min(totalDurationSec, Math.max(0, startSec))
    : 0;
  const rawEndSec = Number.isFinite(endSec) ? endSec : totalDurationSec;
  const maxAllowedEndSec = Math.min(
    totalDurationSec,
    safeStartSec + safeMaxWindowSec,
  );
  const safeEndSec = Math.min(
    maxAllowedEndSec,
    Math.max(safeStartSec, rawEndSec),
  );

  const startFrame = Math.min(
    buffer.length,
    Math.max(0, Math.floor(safeStartSec * sampleRate)),
  );
  const maxFrames = Math.round(safeMaxWindowSec * sampleRate);
  const endFrame = Math.min(
    buffer.length,
    startFrame + maxFrames,
    Math.max(startFrame, Math.round(safeEndSec * sampleRate)),
  );
  const sliceFrames = Math.max(0, endFrame - startFrame);
  const channelCount = Math.max(1, buffer.numberOfChannels);

  const samples: Float32Array[] = [];
  let sumSquares = 0;
  let totalFiniteSamples = 0;
  let peak = 0;

  for (let ch = 0; ch < channelCount; ch += 1) {
    const source = buffer.getChannelData(ch);
    const sliced = new Float32Array(sliceFrames);
    for (let i = 0; i < sliceFrames; i += 1) {
      const raw = source[startFrame + i];
      const value = raw !== undefined && Number.isFinite(raw) ? raw : 0;
      sliced[i] = value;
      sumSquares += value * value;
      totalFiniteSamples += 1;
      const abs = Math.abs(value);
      if (abs > peak) peak = abs;
    }
    samples.push(sliced);
  }

  if (normalizeLufs14 && totalFiniteSamples > 0 && sumSquares > 0 && peak > 0) {
    const rms = Math.sqrt(sumSquares / totalFiniteSamples);
    if (Number.isFinite(rms) && rms > 0) {
      const estimatedLufs = 20 * Math.log10(rms) - 0.691;
      const desiredGain = Math.min(
        16,
        Math.pow(10, (UPLOAD_TARGET_LUFS - estimatedLufs) / 20),
      );
      const peakLimitedGain = Math.min(
        desiredGain,
        UPLOAD_PEAK_CEILING_LINEAR / peak,
      );
      const gain =
        Number.isFinite(peakLimitedGain) && peakLimitedGain > 0
          ? peakLimitedGain
          : 1.0;

      for (const channel of samples) {
        for (let i = 0; i < channel.length; i += 1) {
          const scaled = (channel[i] ?? 0) * gain;
          channel[i] = Math.min(
            UPLOAD_PEAK_CEILING_LINEAR,
            Math.max(-UPLOAD_PEAK_CEILING_LINEAR, scaled),
          );
        }
      }
    }
  }

  const durationMs = Math.round((sliceFrames / sampleRate) * 1000);
  return {
    samples,
    sampleRate,
    durationMs,
  };
}

export function downsamplePcm(
  channels: readonly Float32Array[],
  sourceSampleRate: number,
  targetSampleRate: number,
  downmixMono: boolean,
): { channels: Float32Array[]; sampleRate: number } {
  const sourceFrames = channels[0]?.length ?? 0;
  if (sourceFrames === 0 || channels.length === 0) {
    return {
      channels: [new Float32Array(0)],
      sampleRate: targetSampleRate,
    };
  }

  let workingChannels: Float32Array[];
  if (downmixMono && channels.length > 1) {
    const mono = new Float32Array(sourceFrames);
    const invCount = 1 / channels.length;
    for (let i = 0; i < sourceFrames; i += 1) {
      let sum = 0;
      for (const ch of channels) {
        sum += ch[i] ?? 0;
      }
      mono[i] = sum * invCount;
    }
    workingChannels = [mono];
  } else {
    workingChannels = channels.map((ch) => new Float32Array(ch));
  }

  if (targetSampleRate >= sourceSampleRate) {
    return {
      channels: workingChannels,
      sampleRate: sourceSampleRate,
    };
  }

  const ratio = sourceSampleRate / targetSampleRate;
  const targetFrames = Math.max(1, Math.round(sourceFrames / ratio));
  const resampled = workingChannels.map((src) => {
    const out = new Float32Array(targetFrames);
    for (let i = 0; i < targetFrames; i += 1) {
      const srcPos = i * ratio;
      const idx0 = Math.min(sourceFrames - 1, Math.floor(srcPos));
      const idx1 = Math.min(sourceFrames - 1, idx0 + 1);
      const frac = srcPos - idx0;
      const s0 = src[idx0] ?? 0;
      const s1 = src[idx1] ?? 0;
      out[i] = s0 + (s1 - s0) * frac;
    }
    return out;
  });

  return {
    channels: resampled,
    sampleRate: targetSampleRate,
  };
}

export function encodePcmToWavBytes(
  channels: readonly Float32Array[],
  sampleRate: number,
): Uint8Array {
  const numChannels = Math.max(1, channels.length);
  const numFrames = channels[0]?.length ?? 0;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, Math.round(sampleRate), true);
  view.setUint32(28, Math.round(byteRate), true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let frame = 0; frame < numFrames; frame += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const sample = channels[ch]?.[frame] ?? 0;
      const clamped = Number.isFinite(sample)
        ? Math.min(1, Math.max(-1, sample))
        : 0;
      const int16 =
        clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
      view.setInt16(offset, int16, true);
      offset += 2;
    }
  }

  return new Uint8Array(buffer);
}

export function encodeTrimmedAudioToWavWithinBudget(
  channels: readonly Float32Array[],
  sampleRate: number,
  maxBytes = MAX_UPLOAD_BYTES,
): EncodedUploadAudio {
  const candidates: Array<{ targetRate: number; mono: boolean }> = [
    { targetRate: sampleRate, mono: false },
    { targetRate: sampleRate, mono: true },
    { targetRate: 44_100, mono: true },
    { targetRate: 32_000, mono: true },
    { targetRate: 24_000, mono: true },
    { targetRate: 22_050, mono: true },
    { targetRate: 16_000, mono: true },
    { targetRate: 12_000, mono: true },
  ];

  let lastResult: EncodedUploadAudio | null = null;

  for (const candidate of candidates) {
    const prepared = downsamplePcm(
      channels,
      sampleRate,
      candidate.targetRate,
      candidate.mono,
    );
    const bytes = encodePcmToWavBytes(prepared.channels, prepared.sampleRate);
    const frameCount = prepared.channels[0]?.length ?? 0;
    const result: EncodedUploadAudio = {
      bytes,
      mimeType: "audio/wav",
      sampleRate: prepared.sampleRate,
      channels: prepared.channels.length,
      durationMs: Math.round((frameCount / prepared.sampleRate) * 1000),
    };
    lastResult = result;
    if (bytes.byteLength <= maxBytes) {
      return result;
    }
  }

  return (
    lastResult ?? {
      bytes: encodePcmToWavBytes([new Float32Array(0)], 16_000),
      mimeType: "audio/wav",
      sampleRate: 16_000,
      channels: 1,
      durationMs: 0,
    }
  );
}

export function getSupportedOpusMediaRecorderMimeType(): string | null {
  if (
    typeof MediaRecorder === "undefined"
    || typeof MediaRecorder.isTypeSupported !== "function"
  ) {
    return null;
  }
  const candidates = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus"];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return null;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}
