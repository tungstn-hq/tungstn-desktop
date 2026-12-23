import {
  releasePresentedVideoFrame,
  type NativePresentedVideoFrame,
} from "./native-video-frames";

const DEFAULT_MAX_FRAMES = 3;

interface QueuedFrame {
  deadlineMs: number;
  presented: NativePresentedVideoFrame;
}

export interface PresentationTimelineObserver {
  onDue?(frame: NativePresentedVideoFrame): void;
  onQueued?(frame: NativePresentedVideoFrame, depth: number): void;
  onQueueOverflow?(frame: NativePresentedVideoFrame): void;
  onSuperseded?(frame: NativePresentedVideoFrame): void;
}

/**
 * A bounded queue keyed directly by libWebRTC's translated render deadlines.
 *
 * WebRTC owns playout adaptation. This queue never rebases, cadence-snaps, or
 * adds a second target delay; it only selects the newest frame that is due on
 * the current compositor tick.
 */
export class PresentationTimeline {
  private epoch: string | null = null;
  private queue: QueuedFrame[] = [];

  constructor(
    private readonly maxFrames = DEFAULT_MAX_FRAMES,
    private readonly observer: PresentationTimelineObserver = {},
  ) {}

  get hasFrames(): boolean {
    return this.queue.length > 0;
  }

  nextLeaseExpiryMs(graceMs: number): number | null {
    let earliest = Number.POSITIVE_INFINITY;
    for (const queued of this.queue) {
      earliest = Math.min(
        earliest,
        Math.max(queued.deadlineMs, queued.presented.rendererArrivalMs) + graceMs,
      );
    }
    return Number.isFinite(earliest) ? earliest : null;
  }

  push(presented: NativePresentedVideoFrame): void {
    if (this.epoch !== presented.presentationEpoch) {
      this.releaseQueued();
      this.epoch = presented.presentationEpoch;
    }

    const deadlineMs = Number.isFinite(presented.renderDeadlineMs)
      ? presented.renderDeadlineMs
      : Number.NEGATIVE_INFINITY;
    const entry = { deadlineMs, presented };
    const index = this.queue.findIndex((queued) => queued.deadlineMs > deadlineMs);
    if (index === -1) this.queue.push(entry);
    else this.queue.splice(index, 0, entry);
    this.observer.onQueued?.(presented, this.queue.length);

    while (this.queue.length > this.maxFrames) {
      const dropped = this.queue.shift()?.presented;
      if (dropped) {
        this.observer.onQueueOverflow?.(dropped);
        releaseFrame(dropped);
      }
    }
  }

  takeDue(nowMs: number): NativePresentedVideoFrame | null {
    let selected: NativePresentedVideoFrame | null = null;
    while (this.queue.length > 0) {
      const next = this.queue[0]!;
      if (next.deadlineMs > nowMs) break;
      this.queue.shift();
      this.observer.onDue?.(next.presented);
      if (selected) {
        this.observer.onSuperseded?.(selected);
        releaseFrame(selected);
      }
      selected = next.presented;
    }
    return selected;
  }

  /**
   * Takes the oldest queued frame for an already-paced presentation clock.
   * The local preview uses this after its initial media deadline establishes
   * latency; subsequent display ticks, rather than drifting media deadlines,
   * own presentation cadence.
   */
  takeNext(maxDepth = Number.POSITIVE_INFINITY): NativePresentedVideoFrame | null {
    while (this.queue.length > maxDepth) {
      const superseded = this.queue.shift()?.presented;
      if (superseded) {
        this.observer.onSuperseded?.(superseded);
        releaseFrame(superseded);
      }
    }
    const next = this.queue.shift()?.presented ?? null;
    if (next) this.observer.onDue?.(next);
    return next;
  }

  discard(): void {
    this.releaseQueued();
  }

  discardExpired(nowMs: number, graceMs: number): number {
    let discarded = 0;
    this.queue = this.queue.filter((queued) => {
      const expiresAtMs = Math.max(
        queued.deadlineMs,
        queued.presented.rendererArrivalMs,
      ) + graceMs;
      if (expiresAtMs > nowMs) return true;
      releaseFrame(queued.presented);
      discarded += 1;
      return false;
    });
    return discarded;
  }

  close(): void {
    this.releaseQueued();
    this.epoch = null;
  }

  private releaseQueued(): void {
    for (const queued of this.queue) releaseFrame(queued.presented);
    this.queue = [];
  }
}

function releaseFrame(presented: NativePresentedVideoFrame): void {
  releasePresentedVideoFrame(presented);
}
