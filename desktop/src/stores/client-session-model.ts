import type { LoginResult } from "@/core/types";

export const ACTIVE_CLIENT_STORAGE_KEY = "tungstn.active_client_id";

function readPersistedActiveClientId(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(ACTIVE_CLIENT_STORAGE_KEY);
}

export function persistActiveClientId(clientId: string | null): void {
  if (typeof window === "undefined") return;
  if (clientId) {
    window.localStorage.setItem(ACTIVE_CLIENT_STORAGE_KEY, clientId);
  } else {
    window.localStorage.removeItem(ACTIVE_CLIENT_STORAGE_KEY);
  }
}

export function selectActiveClientId(
  clientIds: string[],
  currentActiveClientId?: string | null,
): string | null {
  if (clientIds.length === 0) return null;

  if (currentActiveClientId && clientIds.includes(currentActiveClientId)) {
    return currentActiveClientId;
  }

  const persistedActiveClientId = readPersistedActiveClientId();
  if (persistedActiveClientId && clientIds.includes(persistedActiveClientId)) {
    return persistedActiveClientId;
  }

  return clientIds[0]!;
}

export function loginSuccessClientId(result: unknown): string | null {
  if (typeof result !== "object" || result === null) {
    return null;
  }
  const outcome = "Success" in result ? result.Success
    : "AlreadyLoggedIn" in result ? result.AlreadyLoggedIn : null;
  const clientId = (outcome as { client_id?: unknown } | null)?.client_id;
  return typeof clientId === "string" && clientId.length > 0 ? clientId : null;
}

export function unexpectedLoginResultMessage(result: LoginResult): string {
  if (result === "Cancelled") {
    return "Login was cancelled.";
  }

  return "Login did not return an active account. Please try again.";
}

export function sessionInvalidatedMessage(
  softLogout: boolean,
  message: string,
): string {
  const trimmed = message.trim();
  if (trimmed.length > 0) return trimmed;

  return softLogout
    ? "Your session expired. Sign in again to continue."
    : "Your session was signed out. Sign in again to continue.";
}
