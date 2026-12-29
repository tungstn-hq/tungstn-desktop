const MIN_INTERVAL_MS = 2;
const MAX_REFRESH_GAP_MS = 250;
const ESTIMATE_ALPHA = 0.05;
const INTEGER_REFRESH_RATIO_TOLERANCE = 0.08;
const MAX_INTEGER_REFRESH_RATIO = 16;
const FRACTIONAL_PRESENTATION_EPSILON = 0.002;

/**
 * Locks local-preview presentation to the display refresh clock.
 *
 * Media timestamps still determine frame order and the initial playout delay,
 * but an independent 60 Hz deadline cannot stay on one phase of a 120 Hz
 * display forever. This clock converts the measured media cadence to refresh
 * ticks so an integer relationship (for example, 60-on-120) remains on the
 * same compositor phase. Non-integer relationships use a fractional
 * accumulator with a stable, evenly distributed refresh pattern.
 */
export class LocalPreviewDisplayCadence {
  private active = false;
  private configuredFrameRateMillihertz: number | null = null;
  private configuredMediaIntervalMs: number | null = null;
  private displayIntervalMs: number | null = null;
  private fractionalProgress = 0;
  private lastMediaTimestampUs: number | null = null;
  private lastRefreshMs: number | null = null;
  private mediaIntervalMs: number | null = null;
  private refreshStepsSincePresentation = 0;

  constructor(frameRateMillihertz: number | null = null) {
    this.setFrameRateMillihertz(frameRateMillihertz);
  }

  /** macOS/Windows supply their output budget; null preserves the Linux estimator. */
  setFrameRateMillihertz(frameRateMillihertz: number | null): void {
    if (frameRateMillihertz !== null && (!Number.isInteger(frameRateMillihertz)
      || frameRateMillihertz < 1_000 || frameRateMillihertz > 240_000)) {
      throw new RangeError("Local preview rate must be 1,000–240,000 millihertz");
    }
    const intervalMs = frameRateMillihertz === null ? null : 1_000_000 / frameRateMillihertz;
    if (intervalMs === this.configuredMediaIntervalMs) return;
    this.configuredFrameRateMillihertz = frameRateMillihertz;
    this.configuredMediaIntervalMs = intervalMs;
    this.resetStream();
  }

  observeFrame(mediaTimestampUs: number): void {
    // A source gap is not a rate change. Do not fold 16.667 ms into an 8.333-ms
    // startup harmonic when the native sender already owns the output-rate contract.
    if (this.configuredMediaIntervalMs !== null) return;
    if (!Number.isFinite(mediaTimestampUs)) return;
    const previous = this.lastMediaTimestampUs;
    this.lastMediaTimestampUs = mediaTimestampUs;
    if (previous === null || mediaTimestampUs <= previous) return;
    this.mediaIntervalMs = updateIntervalEstimate(
      this.mediaIntervalMs,
      (mediaTimestampUs - previous) / 1_000,
    );
  }

  /** Returns null until the first deadline-based presentation establishes phase. */
  onRefresh(nowMs: number): boolean | null {
    const refreshSteps = this.observeRefresh(nowMs);
    if (
      !this.active
      || refreshSteps === null
      || this.displayIntervalMs === null
      || this.mediaIntervalMs === null
    ) {
      return null;
    }

    const refreshesPerFrame = this.mediaIntervalMs / this.displayIntervalMs;
    const integerRatio = Math.round(refreshesPerFrame);
    // An explicit fractional rate such as 59.94 must not be rounded to 60.
    // Unconfigured/Linux cadence retains its existing integer-lock tolerance.
    const allowIntegerLock = this.configuredFrameRateMillihertz === null
      || this.configuredFrameRateMillihertz % 1_000 === 0;
    if (
      allowIntegerLock && integerRatio >= 1
      && integerRatio <= MAX_INTEGER_REFRESH_RATIO
      && Math.abs(refreshesPerFrame - integerRatio)
        <= INTEGER_REFRESH_RATIO_TOLERANCE
    ) {
      this.refreshStepsSincePresentation += refreshSteps;
      if (this.refreshStepsSincePresentation < integerRatio) return false;
      this.refreshStepsSincePresentation %= integerRatio;
      return true;
    }

    this.fractionalProgress += refreshSteps / Math.max(1, refreshesPerFrame);
    if (this.fractionalProgress < 1 - FRACTIONAL_PRESENTATION_EPSILON) {
      return false;
    }
    if (this.configuredFrameRateMillihertz !== null) {
      // Preserve fractional debt when epsilon permits an early opportunity;
      // discarding it would repeatedly round configured 59.94 up to 60 FPS.
      this.fractionalProgress -= Math.max(1, Math.floor(this.fractionalProgress));
    } else {
      this.fractionalProgress = this.fractionalProgress >= 1
        ? this.fractionalProgress % 1
        : 0;
    }
    return true;
  }

  maxCadenceStepMs(): number | null {
    if (!this.active || this.mediaIntervalMs === null) {
      return null;
    }
    if (this.displayIntervalMs === null) {
      return this.mediaIntervalMs;
    }
    const refreshesPerFrame = Math.max(
      1,
      this.mediaIntervalMs / this.displayIntervalMs,
    );
    const integerRatio = Math.round(refreshesPerFrame);
    const allowIntegerLock = this.configuredFrameRateMillihertz === null
      || this.configuredFrameRateMillihertz % 1_000 === 0;
    if (
      allowIntegerLock
      && integerRatio >= 1
      && integerRatio <= MAX_INTEGER_REFRESH_RATIO
      && Math.abs(refreshesPerFrame - integerRatio)
        <= INTEGER_REFRESH_RATIO_TOLERANCE
    ) {
      return integerRatio * this.displayIntervalMs;
    }
    return Math.ceil(refreshesPerFrame) * this.displayIntervalMs;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.fractionalProgress = 0;
    this.refreshStepsSincePresentation = 0;
  }

  resetStream(): void {
    this.active = false;
    this.fractionalProgress = 0;
    this.lastMediaTimestampUs = null;
    this.mediaIntervalMs = this.configuredMediaIntervalMs;
    this.refreshStepsSincePresentation = 0;
  }

  private observeRefresh(nowMs: number): number | null {
    if (!Number.isFinite(nowMs)) return null;
    const previous = this.lastRefreshMs;
    this.lastRefreshMs = nowMs;
    if (previous === null) return null;
    const intervalMs = nowMs - previous;
    if (intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_REFRESH_GAP_MS) {
      return null;
    }
    const previousEstimate = this.displayIntervalMs;
    const refreshSteps = previousEstimate === null
      ? 1
      : Math.max(1, Math.round(intervalMs / previousEstimate));
    const perRefreshIntervalMs = intervalMs / refreshSteps;
    this.displayIntervalMs = updateEstimate(
      previousEstimate,
      perRefreshIntervalMs,
    );
    return refreshSteps;
  }
}

function updateIntervalEstimate(
  estimate: number | null,
  intervalMs: number,
): number | null {
  if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS) {
    return estimate;
  }
  if (estimate === null) return intervalMs;
  const frameMultiple = Math.max(1, Math.round(intervalMs / estimate));
  return updateEstimate(estimate, intervalMs / frameMultiple);
}

function updateEstimate(estimate: number | null, sampleMs: number): number {
  if (estimate === null) return sampleMs;
  return estimate + (sampleMs - estimate) * ESTIMATE_ALPHA;
}
