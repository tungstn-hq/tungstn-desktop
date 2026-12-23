/** Private, versioned stdio shutdown envelope. Never contains QR payloads or account IDs. */
export interface SidecarShutdownReport {
  version: 1;
  qr_drain_complete: boolean;
  remote_cleanup_failed: boolean;
  local_cleanup_pending: boolean;
}

export interface SidecarStopResult {
  report: SidecarShutdownReport | null;
  forced: boolean;
}

export type SidecarStopReason = "quit" | "restart";

export function parseShutdownReport(value: Record<string, unknown>): SidecarShutdownReport | null {
  if (value.version !== 1 || typeof value.qr_drain_complete !== "boolean"
    || typeof value.remote_cleanup_failed !== "boolean" || typeof value.local_cleanup_pending !== "boolean") return null;
  return {
    version: 1,
    qr_drain_complete: value.qr_drain_complete,
    remote_cleanup_failed: value.remote_cleanup_failed,
    local_cleanup_pending: value.local_cleanup_pending,
  };
}

export function cleanupNeedsReview(result: SidecarStopResult): boolean {
  return result.forced || !result.report?.qr_drain_complete
    || result.report.remote_cleanup_failed || result.report.local_cleanup_pending;
}
