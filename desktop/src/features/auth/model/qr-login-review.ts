import type { QrLoginAttempt } from "@/generated/bindings";
import { ownsLiveQrLogin } from "./qr-login-handoff";

export interface QrLoginReview {
  id: string;
  status: "cancelling" | "cancelled" | "signed_in" | "failed" | "reauthentication" | "unknown";
  localCleanupPending: boolean;
  remoteCleanup: { userId: string; deviceId: string } | "unknown" | null;
}

interface ReviewState {
  reviews: QrLoginReview[];
  busy: boolean;
  error: "check" | "release" | null;
}

interface Transport {
  list: () => Promise<QrLoginAttempt[]>;
  release: (id: string) => Promise<void>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** Retain only review text inputs, never QR bytes, authorization codes, or raw errors. */
function project(attempt: QrLoginAttempt): QrLoginReview | null {
  if (ownsLiveQrLogin(attempt.attempt_id)) return null;
  const progress = record(attempt.progress);
  if (progress?.stage === "cancelling") {
    return { id: attempt.attempt_id, status: "cancelling", localCleanupPending: true, remoteCleanup: null };
  }
  // Other stages belong to a live flow in this document, not the retained-result reviewer.
  if (progress?.stage !== "finished") return null;
  const outcome = record(progress.outcome);
  const result = record(outcome?.result);
  const review: QrLoginReview = {
    id: attempt.attempt_id,
    status: "unknown",
    localCleanupPending: outcome?.local_cleanup_pending !== false,
    remoteCleanup: "unknown",
  };
  if (!result || Object.keys(result).length !== 1) return review;
  if ("Err" in result) {
    switch (result.Err) {
      case "saved_session_requires_reauthentication": review.status = "reauthentication"; break;
      case "unsupported_rendezvous": case "protocol": case "device_not_verified": case "storage":
        review.status = "failed"; break;
      default: return review;
    }
  } else if (result.Ok === "Cancelled") {
    review.status = "cancelled";
  } else {
    const ok = record(result.Ok);
    if (!ok || Object.keys(ok).length !== 1) return review;
    const success = record(ok.Success ?? ok.AlreadyLoggedIn);
    const cleanup = record(ok.SsoCleanupFailed);
    if (success && typeof success.client_id === "string" && success.client_id) {
      review.status = "signed_in";
    } else if (cleanup && typeof cleanup.user_id === "string" && cleanup.user_id
      && typeof cleanup.device_id === "string" && cleanup.device_id) {
      review.status = "failed";
      review.remoteCleanup = { userId: cleanup.user_id, deviceId: cleanup.device_id };
      return review;
    } else if (typeof record(ok.Error)?.message === "string") {
      review.status = "failed";
    } else {
      return review;
    }
  }
  review.remoteCleanup = null;
  return review;
}

/** Ephemeral review only: historical authentication never selects or adopts an account. */
export class QrLoginReviewController {
  private state: ReviewState = { reviews: [], busy: false, error: null };
  private listeners = new Set<() => void>();
  private generation = 0;
  private active = false;
  private refreshPending = false;
  private retryDelay = 1_000;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly transport: Transport) {}

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  start = () => {
    if (this.active) return;
    this.active = true;
    this.generation += 1;
    void this.refresh();
  };

  stop = () => {
    this.active = false;
    this.generation += 1;
    this.refreshPending = false;
    this.retryDelay = 1_000;
    clearTimeout(this.timer);
    this.update({ reviews: [], busy: false, error: null });
  };

  refreshAfterHandoff = () => {
    if (!this.active) return;
    if (this.state.busy) this.refreshPending = true;
    else void this.refresh();
  };

  refresh = async () => {
    if (!this.active || this.state.busy) return;
    clearTimeout(this.timer);
    const generation = this.generation;
    this.update({ ...this.state, busy: true });
    try {
      const attempts = await this.transport.list();
      // A malformed envelope cannot erase previously displayed cleanup results.
      if (!Array.isArray(attempts) || attempts.some((entry) => !record(entry)
        || typeof entry.attempt_id !== "string" || !entry.attempt_id)
        || new Set(attempts.map((entry) => entry.attempt_id)).size !== attempts.length) {
        throw new Error("Invalid QR review response");
      }
      if (!this.current(generation)) return;
      this.retryDelay = 1_000;
      this.update({ reviews: attempts.flatMap((attempt) => project(attempt) ?? []), busy: false, error: null });
      this.poll();
    } catch {
      if (this.current(generation)) {
        // Window authority and the sidecar can both recover after focus. Only
        // an identified result warrants a visible cleanup notice.
        this.update({ ...this.state, busy: false, error: this.state.reviews.length ? "check" : null });
        this.timer = setTimeout(() => { void this.refresh(); }, this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
      }
    } finally {
      this.flushHandoff(generation);
    }
  };

  acknowledge = async (id: string) => {
    if (!this.active || this.state.busy
      || ownsLiveQrLogin(id)
      || !this.state.reviews.some((review) => review.id === id && review.status !== "cancelling")) return;
    clearTimeout(this.timer);
    const generation = this.generation;
    this.update({ ...this.state, busy: true });
    try {
      await this.transport.release(id);
      if (!this.current(generation)) return;
      this.update({ reviews: this.state.reviews.filter((review) => review.id !== id), busy: false, error: null });
      this.poll();
    } catch {
      if (this.current(generation)) this.update({ ...this.state, busy: false, error: "release" });
    } finally {
      this.flushHandoff(generation);
    }
  };

  private current(generation: number) { return this.active && this.generation === generation; }

  private flushHandoff(generation: number) {
    if (this.current(generation) && this.refreshPending) {
      this.refreshPending = false;
      void this.refresh();
    }
  }

  private poll() {
    if (this.state.reviews.some((review) => review.status === "cancelling")) {
      this.timer = setTimeout(() => { void this.refresh(); }, 1_000);
    }
  }

  private update(state: ReviewState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}
