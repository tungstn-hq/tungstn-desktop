import type { SecurityState } from "@/core/types";

export const securitySetupStoragePrefix = "tungstn.security_setup.v1.";
const deferredInSession = new Map<string, string>();
export const recoverySavedStoragePrefix = "tungstn.recovery_saved.v1.";

/** UX acknowledgement only: this never grants trust or encryption readiness. */
export function recoveryWasSaved(clientId: string, state: SecurityState): boolean {
  try {
    const saved = window.localStorage.getItem(recoverySavedStoragePrefix + clientId);
    return state.recovery === "enabled" && Boolean(state.recovery_key_id)
      && saved === state.recovery_key_id;
  } catch {
    return false;
  }
}

export function reconcileRecoverySaved(clientId: string, state: SecurityState): void {
  try {
    const saved = window.localStorage.getItem(recoverySavedStoragePrefix + clientId);
    if (saved && (state.recovery_setup === "create_key"
      || (state.recovery_key_id && saved !== state.recovery_key_id))) {
      window.localStorage.removeItem(recoverySavedStoragePrefix + clientId);
    }
  } catch {
    // An unreadable record never counts as acknowledgement.
  }
}

export function acknowledgeRecoverySaved(clientId: string, keyId: string): boolean {
  try {
    window.localStorage.setItem(recoverySavedStoragePrefix + clientId, keyId);
    return true;
  } catch {
    return false;
  }
}

export function clearRecoverySaved(clientId: string): void {
  try {
    window.localStorage.removeItem(recoverySavedStoragePrefix + clientId);
  } catch {
    // A stored acknowledgement still only matches its exact server key ID.
  }
}

function recoverySetupId(state: SecurityState): string | null {
  // Only a confirmed creation capability establishes that recovery is absent.
  if (state.recovery_setup === "create_key") return "absent";
  return state.recovery_key_id ? `key:${state.recovery_key_id}` : null;
}

export function recoveryWasDeferred(clientId: string, state: SecurityState): boolean {
  const setupId = recoverySetupId(state);
  if (!setupId) return false;
  if (deferredInSession.get(clientId) === setupId) return true;
  try {
    return window.localStorage.getItem(securitySetupStoragePrefix + clientId) === setupId;
  } catch {
    return false;
  }
}

export function deferRecovery(clientId: string, state: SecurityState): void {
  const setupId = recoverySetupId(state);
  if (!setupId) return;
  deferredInSession.set(clientId, setupId);
  try {
    // A non-secret server key identifier is UX progress only, never authority
    // to send, verify, replace a key, or suppress the logout save warning.
    window.localStorage.setItem(securitySetupStoragePrefix + clientId, setupId);
  } catch {
    // Deferral still works for this app session when storage is unavailable.
  }
}

export function forgetRecoveryProgress(clientId: string): void {
  deferredInSession.delete(clientId);
  try {
    window.localStorage.removeItem(securitySetupStoragePrefix + clientId);
    window.localStorage.removeItem(recoverySavedStoragePrefix + clientId);
  } catch {
    // Ignore storage failures so remaining cleanup steps still execute.
  }
}
