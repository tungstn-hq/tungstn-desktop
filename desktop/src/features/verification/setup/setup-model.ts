import type { SecurityState } from "@/core/types";

export type SetupStatus = "checking" | "initial_setup" | "confirm_device"
  | "recovery_offer" | "ready" | "unavailable";

/** Presentation of core's SDK projection. No state here authorizes a mutation. */
export function setupStatus(state: SecurityState | null): SetupStatus {
  if (!state) return "checking";
  switch (state.device_verification) {
    case "unknown":
      return "checking";
    case "unverified":
      // Missing local identity information is not permission to reset it.
      return state.cross_signing_identity_exists ? "confirm_device" : "initial_setup";
    case "verified":
      return state.recovery_setup === "create_key" ? "recovery_offer" : "ready";
    default:
      return "unavailable";
  }
}

export function canEnterRecovery(state: SecurityState | null): boolean {
  return state?.recovery_setup === "recover" || state?.recovery_setup === "change_key";
}

/** A last-resort presentation choice, never an inference from a failed check. */
export function canResetIdentity(state: SecurityState | null): boolean {
  return state?.device_verification === "unverified"
    && state.cross_signing_identity_exists
    && ["missing", "partial"].includes(state.cross_signing_private_keys)
    && ["incomplete", "disabled"].includes(state.recovery)
    && ["recover", "verify_device"].includes(state.recovery_setup ?? "unavailable");
}
