import { retireSpaceContentsForClient } from "@/features/spaces/contents/controller/space-contents-controller-registry";
import { clearAccountThreadFiles, clearMediaUploadConfigCache, flushAllDrafts, loadDraftIndex, removeAccountDrafts } from "@/features/timeline/draft-access";
/**
 * Client store: authentication state and client session management.
 */

import { getElectronApi } from "@/core/platform/electron-api";
import { clearRemoteAnimatedImageCache } from "@/features/timeline/model/remote-animated-image-cache";
import { clearTextMessageLinkPreviewCache } from "@/features/timeline/renderers/text/link-preview-cache";
import { clearAccountRendererState, reconcileAccountRendererState } from "./account-renderer-state";
import { invalidateWorkspace, workspaceGeneration } from "./workspace-generation";
import { useNavigationStore } from "@/features/navigation/navigation-store";
import { create } from "zustand";
import { isLoggedIn, loginPassword, loginSso, loginOAuth, logout, probeHomeserver, registerWithToken, requestPasswordResetEmail, resetPasswordWithEmailToken, restoreSessions, submitPasswordResetToken } from "@/core/bridge/auth";
import { getMyProfile } from "@/core/bridge/profile";
import { continueQrLogin } from "@/core/bridge/qr-login";
import type { HomeserverInfo, LoginResult, PasswordResetEmailResult, TokenRegistrationResult, UserProfile } from "@/core/types";
import { useNotificationStore } from "@/stores/notification-store";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { usePresenceStore } from "@/stores/presence-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { resetClientSyncStatuses } from "@/stores/client-sync-status-store";
import { clearAllTimelines } from "@/features/timeline/state/timeline-store-access";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import { useTypingStore } from "@/stores/typing-store";
import { retainEqualValue } from "@/lib/retain-equal-value";
import { createSingleFlightByKey } from "@/lib/single-flight";
import { needsLogoutNotice, normalizeLogoutOutcome, type LogoutNotice } from "./client-logout-model";
import {
  loginSuccessClientId,
  persistActiveClientId,
  selectActiveClientId,
  sessionInvalidatedMessage,
  unexpectedLoginResultMessage,
} from "@/stores/client-session-model";

const profileRefreshSingleFlight = createSingleFlightByKey();

function resetActiveWorkspace(): void {
  profileRefreshSingleFlight.clear();
  useNavigationStore.getState().capture();
  void flushAllDrafts();
  invalidateWorkspace();
  clearAllTimelines();
  clearTextMessageLinkPreviewCache();
  clearRemoteAnimatedImageCache();
  void getElectronApi()?.clearEmbedSession?.({ clearPreviewCache: true })?.catch(() => {});
  useRoomStore.getState().reset();
  useSpaceStore.getState().reset();
  useNotificationStore.getState().reset();
  useIgnoredUsersStore.getState().reset();
  useTypingStore.getState().reset();
  usePresenceStore.getState().reset();
  resetClientSyncStatuses();
  resetRegisteredActiveWorkspaceState();
}

interface ClientState {
  isLoggedIn: boolean;
  clientIds: string[];
  activeClientId: string | null;
  pendingSecuritySetup: string | null;
  homeserverInfo: HomeserverInfo | null;
  isLoading: boolean;
  isRestoring: boolean;
  hasRestored: boolean;
  restoreNeedsRetry: boolean;
  error: string | null;
  myProfile: UserProfile | null;
  ssoCleanupFailures: Array<{ user_id: string; device_id: string }>;
  logoutNotices: LogoutNotice[];

  // Actions
  resetTransientAuthState: () => void;
  dismissSsoCleanupFailure: (userId: string, deviceId: string) => void;
  dismissLogoutNotice: (notice: LogoutNotice) => void;
  checkLoginStatus: () => Promise<void>;
  restoreSessions: (coreRestarted?: boolean) => Promise<void>;
  refreshMyProfile: () => Promise<void>;
  switchAccount: (clientId: string) => Promise<void>;
  probeHomeserver: (url: string) => Promise<HomeserverInfo | null>;
  registerWithToken: (homeserverUrl: string, username: string, password: string, token: string, session: string | null) => Promise<TokenRegistrationResult | null>;
  login: (homeserverUrl: string, username: string, password: string) => Promise<LoginResult>;
  loginOAuth: (homeserverUrl: string, registration?: boolean) => Promise<LoginResult>;
  loginSso: (homeserverUrl: string, idpId?: string | null, registration?: boolean) => Promise<LoginResult>;
  requestPasswordResetEmail: (
    homeserverUrl: string,
    email: string,
    clientSecret: string,
    sendAttempt: number,
  ) => Promise<PasswordResetEmailResult>;
  resetPasswordWithEmailToken: (
    homeserverUrl: string,
    newPassword: string,
    clientSecret: string,
    sid: string,
  ) => Promise<void>;
  submitPasswordResetToken: (
    submitUrl: string,
    clientSecret: string,
    sid: string,
    token: string,
  ) => Promise<void>;
  applySessionInvalidated: (clientId: string, softLogout: boolean, message: string) => void;
  logout: (clientId: string) => Promise<void>;
}

type SetClientState = (state: Partial<ClientState>) => void;
type GetClientState = () => ClientState;

// A soft logout retains the account's local data until reauthentication.
const softLogoutClientIds = new Set<string>();
let authRequest = 0;
let pendingInteractiveAuth: AbortController | null = null;
const logoutRequests = new Map<string, { revision: number; promise: Promise<void> }>();
const sessionRevisions = new Map<string, number>();

function cancelPendingAuth(): number {
  authRequest += 1;
  pendingInteractiveAuth?.abort();
  pendingInteractiveAuth = null;
  return authRequest;
}

/** QR presentation shares cancellation with browser login, account changes, and logout. */
export function reserveQrLoginPresentation(): {
  signal: AbortSignal;
  continueAccount: (attemptId: string) => Promise<"continued" | "unavailable" | "cancelled">;
  release: () => void;
} {
  const request = cancelPendingAuth();
  const controller = new AbortController();
  pendingInteractiveAuth = controller;
  return {
    signal: controller.signal,
    continueAccount: async (attemptId) => {
      const current = () => request === authRequest && !controller.signal.aborted
        && pendingInteractiveAuth === controller;
      if (!current()) return "cancelled";
      const result = await continueQrLogin(attemptId);
      if (!current()) return "cancelled";
      // A retained terminal result is historical. Only this fresh, exact-attempt
      // core capability may select an account; it makes no readiness assertion.
      if (result?.status !== "current" || typeof result.client_id !== "string" || !result.client_id
        || typeof result.newly_signed_in !== "boolean") return "unavailable";
      pendingInteractiveAuth = null;
      applyLoginResult(result.newly_signed_in
        ? { Success: { client_id: result.client_id } }
        : { AlreadyLoggedIn: { client_id: result.client_id } }, useClientStore.setState, useClientStore.getState);
      return "continued";
    },
    release: () => {
      if (pendingInteractiveAuth === controller) pendingInteractiveAuth = null;
      controller.abort();
    },
  };
}

function recordSsoCleanupFailure(result: LoginResult, set: SetClientState, get: GetClientState): boolean {
  if (typeof result !== "object" || result === null || !("SsoCleanupFailed" in result)) return false;
  const failure = result.SsoCleanupFailed;
  if (!failure || typeof failure.user_id !== "string" || typeof failure.device_id !== "string") return false;
  const previous = get().ssoCleanupFailures;
  if (!previous.some((entry) => entry.user_id === failure.user_id && entry.device_id === failure.device_id)) {
    set({ ssoCleanupFailures: [...previous, failure] });
  }
  return true;
}

function applyLoginResult(
  result: LoginResult,
  set: SetClientState,
  get: GetClientState,
): void {
  const successClientId = loginSuccessClientId(result);
  if (successClientId) {
    softLogoutClientIds.delete(successClientId);
    if (typeof result === "object" && "Success" in result) {
      retireSpaceContentsForClient(successClientId);
      clearMediaUploadConfigCache(successClientId);
      sessionRevisions.set(successClientId, (sessionRevisions.get(successClientId) ?? 0) + 1);
    }
    const switched = get().activeClientId !== successClientId;
    const resetWorkspace = switched || (typeof result === "object" && "Success" in result);
    const nextClientIds = Array.from(new Set([...get().clientIds, successClientId]));
    if (resetWorkspace) resetActiveWorkspace();
    persistActiveClientId(successClientId);
    set({
      isLoggedIn: true,
      clientIds: nextClientIds,
      activeClientId: successClientId,
      pendingSecuritySetup: typeof result === "object" && "Success" in result ? successClientId : null,
      myProfile: resetWorkspace ? null : get().myProfile,
      isLoading: false,
      error: null,
    });
    if (resetWorkspace) void get().refreshMyProfile();
  } else if (recordSsoCleanupFailure(result, set, get)) {
    set({ isLoading: false });
  } else if (typeof result === "object" && result !== null && "Error" in result) {
    set({ error: result.Error.message, isLoading: false });
  } else {
    set({ error: unexpectedLoginResultMessage(result), isLoading: false });
  }
}

async function performBrowserLogin(
  operation: (signal: AbortSignal) => Promise<LoginResult>,
  set: SetClientState,
  get: GetClientState,
): Promise<LoginResult> {
  const request = cancelPendingAuth();
  const controller = new AbortController();
  pendingInteractiveAuth = controller;
  set({ isLoading: true, error: null });
  try {
    const result = await operation(controller.signal);
    recordSsoCleanupFailure(result, set, get);
    if (request !== authRequest) return "Cancelled";
    pendingInteractiveAuth = null;
    applyLoginResult(result, set, get);
    return result;
  } catch (e) {
    if (request !== authRequest) return "Cancelled";
    const message = e instanceof Error ? e.message : String(e);
    set({ error: message, isLoading: false });
    throw e;
  }
}

export const useClientStore = create<ClientState>((set, get) => ({
  isLoggedIn: false,
  clientIds: [],
  activeClientId: null,
  pendingSecuritySetup: null,
  homeserverInfo: null,
  isLoading: false,
  isRestoring: true,
  hasRestored: false,
  restoreNeedsRetry: false,
  error: null,
  myProfile: null,
  ssoCleanupFailures: [],
  logoutNotices: [],

  dismissLogoutNotice: (notice) => {
    set({ logoutNotices: get().logoutNotices.filter((entry) => entry !== notice) });
  },

  dismissSsoCleanupFailure: (userId, deviceId) => {
    set({ ssoCleanupFailures: get().ssoCleanupFailures.filter((failure) =>
      failure.user_id !== userId || failure.device_id !== deviceId) });
  },

  resetTransientAuthState: () => {
    cancelPendingAuth();
    set({ isLoading: false, error: null });
  },

  checkLoginStatus: async () => {
    const loggedIn = await isLoggedIn();
    set({ isLoggedIn: loggedIn });
  },

  refreshMyProfile: async () => {
    const { activeClientId } = get();
    if (!activeClientId) {
      set({ myProfile: null });
      return;
    }
    const clientId = activeClientId;
    await profileRefreshSingleFlight.run(clientId, async () => {
      if (get().activeClientId !== clientId) return;
      const generation = workspaceGeneration();
      try {
        const profile = await getMyProfile(clientId);
        if (generation !== workspaceGeneration() || get().activeClientId !== clientId) return;
        set((state) => ({
          myProfile: retainEqualValue(state.myProfile, profile),
        }));
      } catch {
        // leave stale profile rather than clearing it
      }
    });
  },

  switchAccount: async (clientId: string) => {
    const { activeClientId, clientIds } = get();
    if (!clientIds.includes(clientId)) {
      throw new Error(`Cannot switch to unknown account: ${clientId}`);
    }
    if (activeClientId === clientId) return;
    cancelPendingAuth();

    resetActiveWorkspace();
    persistActiveClientId(clientId);
    set({
      activeClientId: clientId,
      pendingSecuritySetup: null,
      myProfile: null,
      homeserverInfo: null,
      isLoading: false,
      error: null,
    });
    await get().refreshMyProfile();
  },

  restoreSessions: async (coreRestarted = false) => {
    const { hasRestored, isRestoring, restoreNeedsRetry, clientIds } = get();
    if (!coreRestarted && hasRestored && (isRestoring || !restoreNeedsRetry)) return;

    const request = authRequest;
    set({ isRestoring: true, hasRestored: true });
    try {
      const { client_ids: restored, needs_retry: needsRetry, soft_logout_client_ids: softLogouts } = await restoreSessions();
      // Login, logout and invalidation may finish while another account is restoring.
      // A stale snapshot must never resurrect an account or undo an explicit switch.
      if (request !== authRequest || clientIds !== get().clientIds || logoutRequests.size > 0) {
        set({ isRestoring: false, restoreNeedsRetry: true });
        return;
      }
      if (!needsRetry && softLogouts) {
        softLogoutClientIds.clear();
        for (const id of softLogouts) softLogoutClientIds.add(id);
        reconcileAccountRendererState(new Set([...restored, ...softLogouts]));
      }
      if (restored.length > 0) {
        const previous = get().activeClientId;
        const activeClientId = selectActiveClientId(restored, previous);
        if (!needsRetry) persistActiveClientId(activeClientId);
        if (previous && previous !== activeClientId) resetActiveWorkspace();
        set({
          isLoggedIn: true,
          clientIds: restored,
          activeClientId,
          ...(previous !== activeClientId ? { pendingSecuritySetup: null, myProfile: null } : {}),
          isRestoring: false,
          restoreNeedsRetry: needsRetry,
        });
        if (previous !== activeClientId) void get().refreshMyProfile();
      } else if (needsRetry) {
        set({ isRestoring: false, restoreNeedsRetry: true });
      } else {
        persistActiveClientId(null);
        resetActiveWorkspace();
        set({
          activeClientId: null, myProfile: null, pendingSecuritySetup: null, isLoggedIn: false,
          clientIds: [], isRestoring: false, restoreNeedsRetry: false,
        });
      }
    } catch {
      set({ isRestoring: false, restoreNeedsRetry: true });
    }
  },

  probeHomeserver: async (url: string) => {
    const request = cancelPendingAuth();
    set({ isLoading: true, error: null, homeserverInfo: null });
    try {
      const info = await probeHomeserver(url);
      if (request !== authRequest) return null;
      set({ homeserverInfo: info, isLoading: false });
      return info;
    } catch (e) {
      if (request !== authRequest) return null;
      const message = e instanceof Error ? e.message : String(e);
      set({ error: message, isLoading: false });
      throw e;
    }
  },

  registerWithToken: async (homeserverUrl, username, password, token, session) => {
    if (get().isLoading) return null;
    const request = cancelPendingAuth();
    set({ isLoading: true, error: null });
    try {
      const result = await registerWithToken(homeserverUrl, username, password, token, session);
      return request === authRequest ? result : null;
    } finally {
      if (request === authRequest) set({ isLoading: false });
    }
  },

  login: async (homeserverUrl: string, username: string, password: string) => {
    const request = cancelPendingAuth();
    set({ isLoading: true, error: null });
    try {
      const result = await loginPassword(homeserverUrl, username, password);
      recordSsoCleanupFailure(result, set, get);
      if (request !== authRequest) return "Cancelled";
      applyLoginResult(result, set, get);
      return result;
    } catch (e) {
      if (request !== authRequest) return "Cancelled";
      const message = e instanceof Error ? e.message : String(e);
      set({ error: message, isLoading: false });
      throw e;
    }
  },

  loginSso: (homeserverUrl, idpId, registration = false) => performBrowserLogin(
    (signal) => loginSso(homeserverUrl, idpId, signal, registration), set, get,
  ),

  loginOAuth: (homeserverUrl, registration = false) => performBrowserLogin(
    (signal) => loginOAuth(homeserverUrl, signal, registration), set, get,
  ),

  requestPasswordResetEmail: async (
    homeserverUrl: string,
    email: string,
    clientSecret: string,
    sendAttempt: number,
  ) => {
    set({ isLoading: true, error: null });
    try {
      const result = await requestPasswordResetEmail(
        homeserverUrl,
        email,
        clientSecret,
        sendAttempt,
      );
      set({ isLoading: false });
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      set({ error: message, isLoading: false });
      throw e;
    }
  },

  resetPasswordWithEmailToken: async (
    homeserverUrl: string,
    newPassword: string,
    clientSecret: string,
    sid: string,
  ) => {
    set({ isLoading: true, error: null });
    try {
      await resetPasswordWithEmailToken(homeserverUrl, newPassword, clientSecret, sid);
      set({ isLoading: false });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      set({ error: message, isLoading: false });
      throw e;
    }
  },

  submitPasswordResetToken: async (
    submitUrl: string,
    clientSecret: string,
    sid: string,
    token: string,
  ) => {
    set({ isLoading: true, error: null });
    try {
      await submitPasswordResetToken(submitUrl, clientSecret, sid, token);
      set({ isLoading: false });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      set({ error: message, isLoading: false });
      throw e;
    }
  },

  applySessionInvalidated: (clientId: string, softLogout: boolean, message: string) => {
    retireSpaceContentsForClient(clientId);
    clearMediaUploadConfigCache(clientId);
    const { activeClientId, clientIds, myProfile } = get();
    // A newly adopted QR account may be invalidated before its continuation
    // reply adds the ID to this renderer's account list.
    cancelPendingAuth();
    if (softLogout) softLogoutClientIds.add(clientId);
    else softLogoutClientIds.delete(clientId);
    if (!clientIds.includes(clientId) && activeClientId !== clientId) {
      if (!softLogout) {
        clearAccountRendererState([clientId],
          clientIds.length === 0 && softLogoutClientIds.size === 0 && !get().restoreNeedsRetry && !get().isRestoring);
      }
      return;
    }

    clearAccountThreadFiles(clientId);
    if (!softLogout) void removeAccountDrafts(clientId, false).catch(() => undefined);
    const nextClientIds = clientIds.filter((id) => id !== clientId);
    const wasActive = activeClientId === clientId;
    const nextActiveClientId = wasActive ? (nextClientIds[0] ?? null) : activeClientId;

    if (wasActive) {
      resetActiveWorkspace();
    }

    if (!softLogout) clearAccountRendererState([clientId],
      nextClientIds.length === 0 && softLogoutClientIds.size === 0 && !get().restoreNeedsRetry && !get().isRestoring);
    persistActiveClientId(nextActiveClientId);
    set({
      clientIds: nextClientIds,
      activeClientId: nextActiveClientId,
      pendingSecuritySetup: null,
      isLoggedIn: nextClientIds.length > 0,
      homeserverInfo: null,
      isLoading: false,
      error: sessionInvalidatedMessage(softLogout, message),
      myProfile: wasActive ? null : myProfile,
    });

    if (nextActiveClientId && wasActive) {
      void get().refreshMyProfile();
    }
  },

  logout: (clientId: string) => {
    const revision = sessionRevisions.get(clientId) ?? 0;
    const pending = logoutRequests.get(clientId);
    if (pending?.revision === revision) return pending.promise;
    clearAccountThreadFiles(clientId);
    clearMediaUploadConfigCache(clientId);
    const request = cancelPendingAuth();
    const operation = (async () => {
      const outcome = normalizeLogoutOutcome(await logout(clientId), clientId);
      let draftCleanupFailed = false;
      // A newer sign-in may have committed before this old IPC response arrived.
      if (revision === (sessionRevisions.get(clientId) ?? 0)) {
        retireSpaceContentsForClient(clientId);
        const ids = get().clientIds.filter((id) => id !== clientId);
        const wasActive = get().activeClientId === clientId;
        const nextActiveClientId = wasActive ? (ids[0] ?? null) : get().activeClientId;
        if (ids.length === 0 || wasActive) {
          resetActiveWorkspace();
        }
        softLogoutClientIds.delete(clientId);
        clearAccountRendererState([clientId],
          ids.length === 0 && softLogoutClientIds.size === 0 && !get().restoreNeedsRetry && !get().isRestoring);
        persistActiveClientId(nextActiveClientId);
        set({
          clientIds: ids,
          activeClientId: nextActiveClientId,
          pendingSecuritySetup: null,
          isLoggedIn: ids.length > 0,
          ...(request === authRequest ? { homeserverInfo: null, isLoading: false, error: null } : {}),
          myProfile: wasActive ? null : get().myProfile,
        });
        if (nextActiveClientId && wasActive) {
          void get().refreshMyProfile();
        }
        clearAccountThreadFiles(clientId);
        clearMediaUploadConfigCache(clientId);
        await removeAccountDrafts(clientId, false).catch(() => { draftCleanupFailed = true; });
      }
      const notice = { ...outcome, draftCleanupFailed };
      if (needsLogoutNotice(notice)) set({ logoutNotices: [...get().logoutNotices, notice] });
    })().finally(() => {
      if (logoutRequests.get(clientId)?.promise === operation) logoutRequests.delete(clientId);
    });
    logoutRequests.set(clientId, { revision, promise: operation });
    return operation;
  },
}));

useClientStore.subscribe((state, previous) => {
  if (state.clientIds !== previous.clientIds) {
    const removed = previous.clientIds.filter(id => !state.clientIds.includes(id));
    if (removed.length) {
      for (const id of removed) clearMediaUploadConfigCache(id);
      useNavigationStore.getState().forgetAccounts(removed);
    }
  }
  if (state.activeClientId !== previous.activeClientId) {
    useNavigationStore.getState().activate(state.activeClientId);
    if (state.activeClientId) void loadDraftIndex(state.activeClientId);
  }
});
