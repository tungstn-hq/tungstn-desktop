interface RollingNumberSamplesOptions {
  capacity: number;
  estimateRefreshInterval: number;
  estimateSampleCount: number;
}

/**
 * Allocation-free numeric ring for renderer hot paths. Array materialization
 * is reserved for explicit snapshots, while the rolling median is refreshed
 * in batches rather than on every sample.
 */
export class RollingNumberSamples {
  private readonly values: Float64Array;
  private readonly estimateRefreshInterval: number;
  private readonly estimateSampleCount: number;
  private count = 0;
  private cursor = 0;
  private cachedRecentMedian: number | null = null;
  private medianInitialized = false;
  private samplesSinceMedian: number;

  constructor({
    capacity,
    estimateRefreshInterval,
    estimateSampleCount,
  }: RollingNumberSamplesOptions) {
    this.values = new Float64Array(capacity);
    this.estimateRefreshInterval = estimateRefreshInterval;
    this.estimateSampleCount = estimateSampleCount;
    this.samplesSinceMedian = estimateRefreshInterval;
  }

  push(value: number): void {
    if (!Number.isFinite(value)) return;
    this.values[this.cursor] = value;
    this.cursor = (this.cursor + 1) % this.values.length;
    this.count = Math.min(this.count + 1, this.values.length);
    this.samplesSinceMedian += 1;
  }

  recentMedian(): number | null {
    if (
      !this.medianInitialized
      || (this.count > 0 && this.count < this.estimateRefreshInterval)
      || this.samplesSinceMedian >= this.estimateRefreshInterval
    ) {
      this.cachedRecentMedian = median(
        this.toArray(this.estimateSampleCount),
      );
      this.medianInitialized = true;
      this.samplesSinceMedian = 0;
    }
    return this.cachedRecentMedian;
  }

  toArray(limit = this.count): number[] {
    const sampleCount = Math.min(this.count, limit);
    const samples = new Array<number>(sampleCount);
    const start = (this.cursor - sampleCount + this.values.length)
      % this.values.length;
    for (let index = 0; index < sampleCount; index += 1) {
      samples[index] = this.values[(start + index) % this.values.length] ?? 0;
    }
    return samples;
  }
}

function median(values: number[]): number | null {
  const sorted = values.toSorted((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : sorted[middle] ?? null;
}
