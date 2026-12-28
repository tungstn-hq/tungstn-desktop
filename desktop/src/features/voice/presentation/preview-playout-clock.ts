const DEFAULT_TARGET_DELAY_MS = 100 / 3;
const DEFAULT_MAX_LATENESS_MS = 50;
const DEFAULT_MAX_FUTURE_LEAD_MS = 250;
const MIN_TRACKED_FRAME_INTERVAL_MS = 2;

/**
 * Maps monotonic media timestamps onto the renderer clock for local preview.
 *
 * WebCodecs output callbacks may bunch otherwise evenly paced frames. Keeping a
 * small playout reserve prevents that callback jitter from becoming visible
 * while discontinuity bounds keep preview latency from growing without limit.
 */
export class PreviewPlayoutClock {
  private anchorMediaUs: number | null = null;
  private anchorRendererMs: number | null = null;
  private estimatedFrameIntervalMs: number | null = null;
  private lastMediaUs: number | null = null;
  private phaseCorrections = 0;
  private reanchors = 0;

  private readonly targetDelayMs: number;
  private readonly maxLatenessMs: number;
  private readonly maxFutureLeadMs: number;

  constructor(
    targetDelayMs = DEFAULT_TARGET_DELAY_MS,
    maxLatenessMs = DEFAULT_MAX_LATENESS_MS,
    maxFutureLeadMs = DEFAULT_MAX_FUTURE_LEAD_MS,
  ) {
    this.targetDelayMs = Number.isFinite(targetDelayMs) && targetDelayMs >= 0
      ? targetDelayMs
      : DEFAULT_TARGET_DELAY_MS;
    this.maxLatenessMs = Number.isFinite(maxLatenessMs) && maxLatenessMs >= 0
      ? maxLatenessMs
      : DEFAULT_MAX_LATENESS_MS;
    this.maxFutureLeadMs = Number.isFinite(maxFutureLeadMs) && maxFutureLeadMs >= 0
      ? maxFutureLeadMs
      : DEFAULT_MAX_FUTURE_LEAD_MS;
  }

  get reanchorCount(): number {
    return this.reanchors;
  }

  get phaseCorrectionCount(): number {
    return this.phaseCorrections;
  }

  deadline(mediaTimestampUs: number, arrivalMs: number): number {
    if (!Number.isFinite(mediaTimestampUs) || !Number.isFinite(arrivalMs)) {
      this.anchorMediaUs = null;
      this.anchorRendererMs = null;
      this.estimatedFrameIntervalMs = null;
      this.lastMediaUs = null;
      return Number.isFinite(arrivalMs) ? arrivalMs + this.targetDelayMs : 0;
    }
    if (
      this.anchorMediaUs === null
      || this.anchorRendererMs === null
      || (this.lastMediaUs !== null && mediaTimestampUs <= this.lastMediaUs)
    ) {
      return this.reanchor(mediaTimestampUs, arrivalMs);
    }

    const mediaIntervalMs = (mediaTimestampUs - this.lastMediaUs!) / 1_000;
    this.updateFrameIntervalEstimate(mediaIntervalMs);
    let deadlineMs = this.anchorRendererMs
      + (mediaTimestampUs - this.anchorMediaUs) / 1_000;
    if (
      !Number.isFinite(deadlineMs)
      || deadlineMs < arrivalMs - this.maxLatenessMs
      || deadlineMs > arrivalMs + this.maxFutureLeadMs
    ) {
      return this.reanchor(mediaTimestampUs, arrivalMs);
    }

    // Capture, RTP, decoder, and renderer clocks are independent. Even a tiny
    // rate mismatch accumulates indefinitely if the first frame remains the
    // sole anchor. Correct phase in whole-frame steps so latency stays bounded
    // without turning decoder callback jitter into uneven presentation timing.
    const frameIntervalMs = this.estimatedFrameIntervalMs;
    if (frameIntervalMs !== null) {
      const phaseErrorMs = deadlineMs - arrivalMs - this.targetDelayMs;
      const phaseTriggerMs = Math.min(frameIntervalMs, this.targetDelayMs);
      if (phaseTriggerMs > 0 && Math.abs(phaseErrorMs) >= phaseTriggerMs) {
        const frameSteps = Math.max(
          1,
          Math.round(Math.abs(phaseErrorMs) / frameIntervalMs),
        );
        const correctionMs = -Math.sign(phaseErrorMs)
          * frameSteps
          * frameIntervalMs;
        // On low-FPS streams (e.g. <= 15 FPS where frameIntervalMs >= 2 * targetDelayMs),
        // a whole-frame step would overshoot into the opposite trigger band and oscillate
        // indefinitely; reanchor cleanly instead.
        if (Math.abs(phaseErrorMs + correctionMs) >= phaseTriggerMs) {
          return this.reanchor(mediaTimestampUs, arrivalMs);
        }
        this.anchorRendererMs += correctionMs;
        deadlineMs += correctionMs;
        this.phaseCorrections += 1;
      }
    }
    this.lastMediaUs = mediaTimestampUs;
    return deadlineMs;
  }

  private reanchor(mediaTimestampUs: number, arrivalMs: number): number {
    this.reanchors += 1;
    this.anchorMediaUs = mediaTimestampUs;
    this.anchorRendererMs = arrivalMs + this.targetDelayMs;
    this.estimatedFrameIntervalMs = null;
    this.lastMediaUs = mediaTimestampUs;
    return this.anchorRendererMs;
  }

  private updateFrameIntervalEstimate(mediaIntervalMs: number): void {
    if (
      !Number.isFinite(mediaIntervalMs)
      || mediaIntervalMs < MIN_TRACKED_FRAME_INTERVAL_MS
    ) {
      return;
    }
    if (
      this.estimatedFrameIntervalMs === null
      || mediaIntervalMs < this.estimatedFrameIntervalMs * 0.6
    ) {
      this.estimatedFrameIntervalMs = mediaIntervalMs;
      return;
    }

    // A timestamp gap can represent dropped encoded frames. Fold it back to a
    // per-frame sample before gently tracking a genuine frame-rate change.
    const frameMultiple = Math.max(
      1,
      Math.round(mediaIntervalMs / this.estimatedFrameIntervalMs),
    );
    const sampleMs = mediaIntervalMs / frameMultiple;
    this.estimatedFrameIntervalMs += (
      sampleMs - this.estimatedFrameIntervalMs
    ) * 0.05;
  }
}
