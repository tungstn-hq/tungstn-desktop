import type { VoipVideoStreamStats } from "@/core/types";

export type NativeVideoReceiveFailure =
  | "waiting_for_keyframe"
  | "decode"
  | "preparation"
  | "import"
  | "presentation";

const UNAVAILABLE_AFTER_MS = 5_000;

/** Complete-frame activity arms this watchdog. Packet keepalives, an idle source and
 * WebRTC's framesRendered counter cannot prove that new video should be visible. */
export class NativeVideoReceiveHealth {
  private previous: VoipVideoStreamStats | null = null;
  private stalledSince: number | null = null;
  private lastInputAt: number | null = null;
  private lastPresentedAt: number | null = null;
  private importFailuresAtPresentation = 0;
  private preparationFailuresAtPresentation = 0;
  private failure: NativeVideoReceiveFailure | null = null;

  presented(now: number): void {
    this.lastPresentedAt = now;
    this.stalledSince = null;
    this.failure = null;
    this.preparationFailuresAtPresentation = this.previous?.native_receive?.decoder?.preparation_failures ?? 0;
    this.importFailuresAtPresentation = this.previous?.native_receive?.presentation.import_failures ?? 0;
  }

  sample(stats: VoipVideoStreamStats, now: number): NativeVideoReceiveFailure | null {
    const previous = this.previous;
    this.previous = stats;
    const input = stats.frames_received ?? stats.native_receive?.decoder?.inputs ?? 0;
    let previousInput = previous?.frames_received ?? previous?.native_receive?.decoder?.inputs ?? 0;
    if (
      previous && (
        stats.receiver_id !== previous.receiver_id
        || stats.ssrc !== previous.ssrc
        || stats.native_receive?.decoder?.id !== previous.native_receive?.decoder?.id
        || input < previousInput
      )
    ) {
      this.stalledSince = null;
      this.lastPresentedAt = null;
      this.lastInputAt = null;
      this.failure = null;
      this.importFailuresAtPresentation = 0;
      this.preparationFailuresAtPresentation = 0;
      previousInput = 0;
    }
    if (input > previousInput) {
      this.stalledSince ??= this.lastInputAt !== null && now - this.lastInputAt < 2_500
        ? Math.max(this.lastPresentedAt ?? this.lastInputAt, this.lastInputAt)
        : now;
      this.lastInputAt = now;
    }
    // A recently rendered frame satisfies activity sampled slightly later by native stats.
    if (this.lastPresentedAt !== null && now - this.lastPresentedAt < 1_500) {
      this.stalledSince = null;
      return null;
    }
    if (this.stalledSince === null || now - this.stalledSince < UNAVAILABLE_AFTER_MS) {
      return this.failure;
    }
    const native = stats.native_receive;
    const decoder = native?.decoder;
    const presentation = native?.presentation;
    if (presentation?.failure === "import_failed"
      || (presentation?.import_failures ?? 0) > this.importFailuresAtPresentation) {
      this.failure = "import";
    } else if (presentation?.failure === "preparation_failed" || (decoder?.preparation_failures ?? 0) > this.preparationFailuresAtPresentation) {
      this.failure = "preparation";
    } else if (decoder?.failed) {
      this.failure = "decode";
    } else if (decoder?.waiting_for_keyframe) {
      this.failure = "waiting_for_keyframe";
    } else {
      // Absent native evidence, report only the stage that the observations establish.
      this.failure = (stats.frames_decoded ?? 0) === 0 ? "decode" : "presentation";
    }
    return this.failure;
  }
}
