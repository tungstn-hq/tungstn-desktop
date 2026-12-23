import type { LogoutOutcome } from "@/core/types";

export interface LogoutNotice extends LogoutOutcome {
  draftCleanupFailed: boolean;
}

/** An old sidecar or unknown field must never imply successful cleanup. */
export function normalizeLogoutOutcome(value: unknown, clientId: string): LogoutOutcome {
  const outcome = value && typeof value === "object" ? value as Partial<LogoutOutcome> : {};
  return {
    client_id: clientId,
    user_id: typeof outcome.user_id === "string" ? outcome.user_id : "",
    device_id: typeof outcome.device_id === "string" ? outcome.device_id : "",
    automatic_restore_blocked: outcome.automatic_restore_blocked === true,
    server_revocation: outcome.server_revocation === "revoked" ? "revoked" : "unconfirmed",
    local_credentials: outcome.local_credentials === "complete" ? "complete" :
      outcome.local_credentials === "incomplete" ? "incomplete" : "unknown",
    local_store: outcome.local_store === "complete" ? "complete" :
      outcome.local_store === "incomplete" ? "incomplete" : "unknown",
  };
}

export function needsLogoutNotice(outcome: LogoutNotice): boolean {
  return outcome.server_revocation !== "revoked" || outcome.local_credentials !== "complete" ||
    outcome.local_store !== "complete" || outcome.draftCleanupFailed;
}
