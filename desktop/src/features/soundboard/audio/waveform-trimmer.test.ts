import { describe, expect, it } from "vitest";
import {
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_DURATION_SEC,
  TRIM_WINDOW_MAX_SEC,
  UPLOAD_PEAK_CEILING_LINEAR,
  displayNameFromFilename,
  encodePcmToWavBytes,
  encodeTrimmedAudioToWavWithinBudget,
  extractWaveformPeaks,
  sliceAndNormalizeAudioBuffer,
  slugifySoundboardShortcode,
} from "./waveform-trimmer";

function makeFakeAudioBuffer(
  channels: Float32Array[],
  sampleRate: number,
): AudioBuffer {
  const length = channels[0]?.length ?? 0;
  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: channels.length,
    getChannelData: (index: number) => channels[index] ?? new Float32Array(length),
    copyFromChannel: () => undefined,
    copyToChannel: () => undefined,
  } as unknown as AudioBuffer;
}

describe("waveform-trimmer", () => {
  it("extracts normalized waveform peaks in [0, 1]", () => {
    const samples = new Float32Array([0.1, 0.25, 0.5, 1.0, 0.0, 0.5, 0.25, 0.0]);
    const buffer = makeFakeAudioBuffer([samples], 8);
    const peaks = extractWaveformPeaks(buffer, 4);

    expect(peaks).toHaveLength(4);
    expect(peaks[0]).toBeCloseTo(0.25, 4);
    expect(peaks[1]).toBeCloseTo(1.0, 4);
    expect(peaks[2]).toBeCloseTo(0.5, 4);
    expect(peaks[3]).toBeCloseTo(0.25, 4);
  });

  it("caps sliced duration to 5.0 seconds even when endSec exceeds window", () => {
    const sampleRate = 1000;
    const tenSeconds = new Float32Array(sampleRate * 10).fill(0.2);
    const buffer = makeFakeAudioBuffer([tenSeconds], sampleRate);

    const sliced = sliceAndNormalizeAudioBuffer(buffer, 1.0, 9.5, false);
    expect(sliced.durationMs).toBe(TRIM_WINDOW_MAX_SEC * 1000);
    expect(sliced.samples[0]?.length).toBe(sampleRate * TRIM_WINDOW_MAX_SEC);
  });

  it("preserves untrimmed 5.01s-5.2s clips when maxWindowSec is MAX_UPLOAD_DURATION_SEC", () => {
    const sampleRate = 1000;
    const frames = Math.round(5.15 * sampleRate);
    const clip = new Float32Array(frames).fill(0.1);
    const buffer = makeFakeAudioBuffer([clip], sampleRate);

    const preserved = sliceAndNormalizeAudioBuffer(
      buffer,
      0,
      5.15,
      true,
      MAX_UPLOAD_DURATION_SEC,
    );
    expect(preserved.durationMs).toBe(5150);
    expect(preserved.samples[0]?.length).toBe(frames);
  });

  it("normalizes quiet audio toward -14 LUFS while respecting the -1 dBFS peak ceiling", () => {
    const sampleRate = 1000;
    const quiet = new Float32Array(sampleRate);
    for (let i = 0; i < quiet.length; i += 1) {
      quiet[i] = 0.02 * Math.sin((2 * Math.PI * 100 * i) / sampleRate);
    }
    const buffer = makeFakeAudioBuffer([quiet], sampleRate);

    const normalized = sliceAndNormalizeAudioBuffer(buffer, 0, 1.0, true);
    const out = normalized.samples[0]!;
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < out.length; i += 1) {
      const value = out[i] ?? 0;
      peak = Math.max(peak, Math.abs(value));
      sumSq += value * value;
    }
    const rms = Math.sqrt(sumSq / out.length);
    const lufs = 20 * Math.log10(rms) - 0.691;

    expect(peak).toBeLessThanOrEqual(UPLOAD_PEAK_CEILING_LINEAR + 1e-4);
    expect(lufs).toBeGreaterThan(-16);
    expect(lufs).toBeLessThan(-12);
  });

  it("clamps spiky audio to -1 dBFS ceiling during normalization", () => {
    const sampleRate = 1000;
    const spiky = new Float32Array(sampleRate).fill(0.001);
    spiky[500] = 0.99;
    const buffer = makeFakeAudioBuffer([spiky], sampleRate);

    const normalized = sliceAndNormalizeAudioBuffer(buffer, 0, 1.0, true);
    const out = normalized.samples[0]!;
    let peak = 0;
    for (let i = 0; i < out.length; i += 1) {
      peak = Math.max(peak, Math.abs(out[i] ?? 0));
    }
    expect(peak).toBeLessThanOrEqual(UPLOAD_PEAK_CEILING_LINEAR + 1e-4);
  });

  it("encodes valid RIFF WAVE PCM headers", () => {
    const wav = encodePcmToWavBytes([new Float32Array([0, 0.5, -0.5, 0])], 16_000);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(wav.byteLength).toBe(44 + 8);
  });

  it("downsamples 5.0s stereo 48kHz audio so WAV fits strictly within 512 KiB budget", () => {
    const sampleRate = 48_000;
    const frames = sampleRate * 5;
    const left = new Float32Array(frames).fill(0.25);
    const right = new Float32Array(frames).fill(-0.25);

    const encoded = encodeTrimmedAudioToWavWithinBudget(
      [left, right],
      sampleRate,
      MAX_UPLOAD_BYTES,
    );

    expect(encoded.mimeType).toBe("audio/wav");
    expect(encoded.bytes.byteLength).toBeLessThanOrEqual(MAX_UPLOAD_BYTES);
    expect(String.fromCharCode(...encoded.bytes.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...encoded.bytes.slice(8, 12))).toBe("WAVE");
    expect(encoded.durationMs).toBeGreaterThanOrEqual(4_900);
  });

  it("derives valid shortcodes and display names from filenames", () => {
    expect(slugifySoundboardShortcode("Epic Airhorn!.mp3")).toBe("epic_airhorn");
    expect(slugifySoundboardShortcode("   ")).toBe("sound");
    expect(displayNameFromFilename("drum_roll-2026.ogg")).toBe("drum roll 2026");
    expect(displayNameFromFilename("a.wav")).toBe("New Sound");
  });

  it("stride-samples large buffers cleanly in extractWaveformPeaks", () => {
    const length = 1_000_000;
    const large = new Float32Array(length);
    for (let i = 0; i < length; i += 1024) {
      large[i] = 0.5;
    }
    const buffer = makeFakeAudioBuffer([large], 48_000);
    const peaks = extractWaveformPeaks(buffer, 64);

    expect(peaks).toHaveLength(64);
    for (const peak of peaks) {
      expect(Number.isFinite(peak)).toBe(true);
      expect(peak).toBeGreaterThanOrEqual(0);
      expect(peak).toBeLessThanOrEqual(1);
    }
  });
});
