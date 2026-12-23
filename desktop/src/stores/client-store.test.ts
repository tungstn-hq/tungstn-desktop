// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
  restoreSessions: vi.fn(),
  loginPassword: vi.fn(),
  loginSso: vi.fn(),
  requestPasswordResetEmail: vi.fn(),
  resetPasswordWithEmailToken: vi.fn(),
  submitPasswordResetToken: vi.fn(),
  getMyProfile: vi.fn(),
  logout: vi.fn(),
  probeHomeserver: vi.fn(),
}));

vi.mock("@/core/bridge/auth", () => ({
  probeHomeserver: (input: string) => bridgeMocks.probeHomeserver(input),
  restoreSessions: () => bridgeMocks.restoreSessions(),
  loginPassword: (homeserverUrl: string, username: string, password: string) =>
    bridgeMocks.loginPassword(homeserverUrl, username, password),
  loginSso: (...args: unknown[]) => bridgeMocks.loginSso(...args),
  logout: (clientId: string) => bridgeMocks.logout(clientId),
  requestPasswordResetEmail: (
    homeserverUrl: string,
    email: string,
    clientSecret: string,
    sendAttempt: number,
  ) => bridgeMocks.requestPasswordResetEmail(homeserverUrl, email, clientSecret, sendAttempt),
  resetPasswordWithEmailToken: (
    homeserverUrl: string,
    newPassword: string,
    clientSecret: string,
    sid: string,
  ) => bridgeMocks.resetPasswordWithEmailToken(homeserverUrl, newPassword, clientSecret, sid),
  submitPasswordResetToken: (
    submitUrl: string,
    clientSecret: string,
    sid: string,
    token: string,
  ) => bridgeMocks.submitPasswordResetToken(submitUrl, clientSecret, sid, token),
}));
vi.mock("@/core/bridge/profile", () => ({
  getMyProfile: (clientId: string) => bridgeMocks.getMyProfile(clientId),
}));

import type { SessionRestoreReport } from "@/core/types";
import {
  approveRemoteAnimatedImageForSession,
  clearRemoteAnimatedImageCache,
  isRemoteAnimatedImageSessionApproved,
  loadRemoteAnimatedImageForClient,
  retainCachedRemoteAnimatedImage,
} from "@/features/timeline/model/remote-animated-image-cache";
import {
  getCachedOEmbedPreview,
  setCachedOEmbedPreview,
} from "@/features/timeline/renderers/text/link-preview-cache";
import { workspaceGeneration } from "./workspace-generation";
import { useClientStore } from "./client-store";

beforeEach(() => {
  useClientStore.getState().resetTransientAuthState();
  bridgeMocks.restoreSessions.mockReset();
  bridgeMocks.loginPassword.mockReset();
  bridgeMocks.loginSso.mockReset();
  bridgeMocks.requestPasswordResetEmail.mockReset();
  bridgeMocks.resetPasswordWithEmailToken.mockReset();
  bridgeMocks.submitPasswordResetToken.mockReset();
  bridgeMocks.getMyProfile.mockReset();
  bridgeMocks.logout.mockReset();
  bridgeMocks.probeHomeserver.mockReset();
  window.localStorage.clear();
  useClientStore.setState({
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
  });
});

describe("client store — provider discovery", () => {
  const info = {
    url: "https://api.example.org/", server_name: "example.org", login_hint: null,
    supports_password_login: true, supports_sso: false, sso_oauth_aware_preferred: false,
    sso_flows: [], sliding_sync_available: false,
  };

  it("does not replace a newer provider with an older completion", async () => {
    let resolveOld!: (value: typeof info) => void;
    bridgeMocks.probeHomeserver.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const old = useClientStore.getState().probeHomeserver("old.example.org");
    bridgeMocks.probeHomeserver.mockResolvedValueOnce(info);
    await useClientStore.getState().probeHomeserver("example.org");
    resolveOld({ ...info, url: "https://old.example.org/" });
    expect(await old).toBeNull();
    expect(useClientStore.getState().homeserverInfo).toEqual(info);
    expect(useClientStore.getState().isLoading).toBe(false);
  });

  it("ignores a probe failure after cancellation while preserving a new pending request", async () => {
    let rejectOld!: (error: Error) => void;
    let resolveNew!: (value: typeof info) => void;
    bridgeMocks.probeHomeserver.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    const old = useClientStore.getState().probeHomeserver("old.example.org");
    useClientStore.getState().resetTransientAuthState();
    bridgeMocks.probeHomeserver.mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    const current = useClientStore.getState().probeHomeserver("example.org");
    rejectOld(new Error("old network failure"));
    expect(await old).toBeNull();
    expect(useClientStore.getState().error).toBeNull();
    expect(useClientStore.getState().isLoading).toBe(true);
    resolveNew(info);
    await current;
  });

  it("drops a probe after account switching", async () => {
    let resolveProbe!: (value: typeof info) => void;
    bridgeMocks.probeHomeserver.mockImplementationOnce(() => new Promise((resolve) => { resolveProbe = resolve; }));
    useClientStore.setState({ clientIds: ["a", "b"], activeClientId: "a" });
    const pending = useClientStore.getState().probeHomeserver("example.org");
    bridgeMocks.getMyProfile.mockResolvedValue(null);
    await useClientStore.getState().switchAccount("b");
    resolveProbe(info);
    expect(await pending).toBeNull();
    expect(useClientStore.getState().homeserverInfo).toBeNull();
  });

  it("clears renderer preview cache and triggers main-process embed session cleanup on switchAccount", async () => {
    clearRemoteAnimatedImageCache();
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
    const clearEmbedSession = vi.fn(async () => {});
    const originalApi = (window as { electronAPI?: unknown }).electronAPI;
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { clearEmbedSession },
    });
    try {
      const targetUrl = "https://vimeo.com/76979871/abcdef12";
      const gifUrl = "https://cdn.example.org/switch.gif";
      setCachedOEmbedPreview("a", targetUrl, {
        url: targetUrl,
        title: "Account A Unlisted Film",
        description: null,
        image_url: null,
        site_name: "Vimeo",
        author_name: null,
        embed_url: null,
      });
      const cachedGif = await loadRemoteAnimatedImageForClient("a", gifUrl, {
        loader: async () => ({
          ok: true,
          bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
          mimeType: "image/gif",
        }),
      });
      expect(cachedGif.ok).toBe(true);
      if (!cachedGif.ok) return;
      approveRemoteAnimatedImageForSession("a", gifUrl);
      expect(getCachedOEmbedPreview("a", targetUrl)?.title).toBe("Account A Unlisted Film");

      useClientStore.setState({ clientIds: ["a", "b"], activeClientId: "a" });
      bridgeMocks.getMyProfile.mockResolvedValue(null);
      await useClientStore.getState().switchAccount("b");

      expect(getCachedOEmbedPreview("a", targetUrl)).toBeUndefined();
      expect(getCachedOEmbedPreview("b", targetUrl)).toBeUndefined();
      expect(retainCachedRemoteAnimatedImage("a", gifUrl)).toBeNull();
      expect(isRemoteAnimatedImageSessionApproved("a", gifUrl)).toBe(false);
      expect(revokeSpy).toHaveBeenCalledWith(cachedGif.handle.objectUrl);
      expect(clearEmbedSession).toHaveBeenCalledExactlyOnceWith({ clearPreviewCache: true });
    } finally {
      clearRemoteAnimatedImageCache();
      revokeSpy.mockRestore();
      if (originalApi === undefined) {
        delete (window as { electronAPI?: unknown }).electronAPI;
      } else {
        Object.defineProperty(window, "electronAPI", { configurable: true, value: originalApi });
      }
    }
  });
});

describe("client store — password reset", () => {
  it("exposes the email-token password reset sequence without changing login state", async () => {
    bridgeMocks.requestPasswordResetEmail.mockResolvedValue({
      sid: "reset-session",
      submit_url: null,
    });
    bridgeMocks.resetPasswordWithEmailToken.mockResolvedValue(undefined);
    bridgeMocks.submitPasswordResetToken.mockResolvedValue(undefined);

    const emailResult = await useClientStore
      .getState()
      .requestPasswordResetEmail("https://matrix.example", "alice@example.com", "secret", 1);
    await useClientStore
      .getState()
      .submitPasswordResetToken("https://matrix.example/submit", "secret", "reset-session", "123456");
    await useClientStore
      .getState()
      .resetPasswordWithEmailToken("https://matrix.example", "new-secret", "secret", "reset-session");

    expect(emailResult).toEqual({ sid: "reset-session", submit_url: null });
    expect(bridgeMocks.requestPasswordResetEmail).toHaveBeenCalledWith(
      "https://matrix.example",
      "alice@example.com",
      "secret",
      1,
    );
    expect(bridgeMocks.submitPasswordResetToken).toHaveBeenCalledWith(
      "https://matrix.example/submit",
      "secret",
      "reset-session",
      "123456",
    );
    expect(bridgeMocks.resetPasswordWithEmailToken).toHaveBeenCalledWith(
      "https://matrix.example",
      "new-secret",
      "secret",
      "reset-session",
    );
    expect(useClientStore.getState().isLoggedIn).toBe(false);
    expect(useClientStore.getState().isLoading).toBe(false);
  });
});

describe("client store — session restore", () => {
  it("keeps restoring true while the first restore is still in flight", async () => {
    let resolveRestore: (report: SessionRestoreReport) => void = () => {};
    bridgeMocks.restoreSessions.mockImplementation(
      () => new Promise<SessionRestoreReport>((resolve) => { resolveRestore = resolve; }),
    );

    const firstRestore = useClientStore.getState().restoreSessions();
    await Promise.resolve();

    expect(useClientStore.getState().isRestoring).toBe(true);
    expect(useClientStore.getState().hasRestored).toBe(true);

    await useClientStore.getState().restoreSessions();
    expect(useClientStore.getState().isRestoring).toBe(true);

    resolveRestore({ client_ids: ["client-a"], needs_retry: false });
    await firstRestore;

    expect(useClientStore.getState().isRestoring).toBe(false);
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
    expect(useClientStore.getState().isLoggedIn).toBe(true);
  });
  it("preserves the selected account and workspace on failure and retries after storage recovers", async () => {
    window.localStorage.setItem("tungstn.active_client_id", "client-b");
    const before = workspaceGeneration();
    bridgeMocks.restoreSessions.mockRejectedValueOnce(new Error("unavailable"));
    await useClientStore.getState().restoreSessions();
    expect(useClientStore.getState().restoreNeedsRetry).toBe(true);
    expect(window.localStorage.getItem("tungstn.active_client_id")).toBe("client-b");
    expect(workspaceGeneration()).toBe(before);

    bridgeMocks.restoreSessions.mockResolvedValueOnce({ client_ids: [], needs_retry: true });
    await useClientStore.getState().restoreSessions();
    expect(workspaceGeneration()).toBe(before);
    expect(window.localStorage.getItem("tungstn.active_client_id")).toBe("client-b");

    bridgeMocks.restoreSessions.mockResolvedValueOnce({ client_ids: ["client-a", "client-b"], needs_retry: false });
    await useClientStore.getState().restoreSessions();
    expect(useClientStore.getState()).toMatchObject({
      activeClientId: "client-b", restoreNeedsRetry: false, isRestoring: false,
    });
    await useClientStore.getState().restoreSessions();
    expect(bridgeMocks.restoreSessions).toHaveBeenCalledTimes(3);
  });

  it.each(["switch", "logout"] as const)("keeps a healthy workspace usable and honors a %s during retry", async (action) => {
    window.localStorage.setItem("tungstn.active_client_id", "blocked");
    bridgeMocks.restoreSessions.mockResolvedValueOnce({ client_ids: ["a", "b"], needs_retry: true });
    await useClientStore.getState().restoreSessions();
    expect(useClientStore.getState()).toMatchObject({ activeClientId: "a", isLoggedIn: true, restoreNeedsRetry: true });
    expect(window.localStorage.getItem("tungstn.active_client_id")).toBe("blocked");

    let resolveRetry!: (report: SessionRestoreReport) => void;
    bridgeMocks.restoreSessions.mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    const retry = useClientStore.getState().restoreSessions();
    if (action === "switch") {
      await useClientStore.getState().switchAccount("b");
    } else {
      bridgeMocks.logout.mockResolvedValueOnce(null);
      await useClientStore.getState().logout("a");
    }
    resolveRetry({ client_ids: ["blocked", "a", "b"], needs_retry: false });
    await retry;
    expect(useClientStore.getState().activeClientId).toBe("b");
    expect(useClientStore.getState().clientIds).toEqual(action === "switch" ? ["a", "b"] : ["b"]);
    expect(window.localStorage.getItem("tungstn.active_client_id")).toBe("b");
  });

});

describe("client store — session invalidation", () => {
  it("reconciles retired accounts after restart and preserves soft logouts and incomplete restores", async () => {
    const retired = "tungstn.recovery_saved.v1.retired";
    const retained = "tungstn.recovery_saved.v1.reauthenticate";
    localStorage.setItem(retired, "retired key");
    localStorage.setItem(retained, "retained key");
    bridgeMocks.restoreSessions.mockResolvedValueOnce({ client_ids: [], needs_retry: true, soft_logout_client_ids: [] });
    await useClientStore.getState().restoreSessions();
    expect(localStorage.getItem(retired)).toBe("retired key");
    bridgeMocks.restoreSessions.mockResolvedValueOnce({ client_ids: [], needs_retry: false, soft_logout_client_ids: ["reauthenticate"] });
    await useClientStore.getState().restoreSessions();
    expect(localStorage.getItem(retired)).toBeNull();
    expect(localStorage.getItem(retained)).toBe("retained key");
  });

  it("removes the invalidated active client and sends a single-account user to login", () => {
    window.localStorage.setItem("tungstn.active_client_id", "client-a");
    useClientStore.setState({
      isLoggedIn: true,
      clientIds: ["client-a"],
      activeClientId: "client-a",
      error: null,
      myProfile: {
        user_id: "@alice:example.com",
        device_id: "DEVICE",
        display_name: "Alice",
        avatar_url: null,
        profile_status: null,
        profile_bio: null,
        username_style: null,
        username_style_state: "absent",
        banner_url: null,
        member_card_background: null,
        member_card_background_state: "absent",
      },
    });

    useClientStore.getState().applySessionInvalidated("client-a", true, "");

    expect(useClientStore.getState().isLoggedIn).toBe(false);
    expect(useClientStore.getState().clientIds).toEqual([]);
    expect(useClientStore.getState().activeClientId).toBeNull();
    expect(useClientStore.getState().myProfile).toBeNull();
    expect(useClientStore.getState().error).toBe("Your session expired. Sign in again to continue.");
    expect(window.localStorage.getItem("tungstn.active_client_id")).toBeNull();
  });

  it("switches to the next account when the active account is invalidated", () => {
    window.localStorage.setItem("tungstn.active_client_id", "client-a");
    useClientStore.setState({
      isLoggedIn: true,
      clientIds: ["client-a", "client-b"],
      activeClientId: "client-a",
      error: null,
      myProfile: {
        user_id: "@alice:example.com",
        device_id: "DEVICE",
        display_name: "Alice",
        avatar_url: null,
        profile_status: null,
        profile_bio: null,
        username_style: null,
        username_style_state: "absent",
        banner_url: null,
        member_card_background: null,
        member_card_background_state: "absent",
      },
    });

    useClientStore.getState().applySessionInvalidated("client-a", false, "Session revoked");

    expect(useClientStore.getState().isLoggedIn).toBe(true);
    expect(useClientStore.getState().clientIds).toEqual(["client-b"]);
    expect(useClientStore.getState().activeClientId).toBe("client-b");
    expect(useClientStore.getState().error).toBe("Session revoked");
    expect(window.localStorage.getItem("tungstn.active_client_id")).toBe("client-b");
  });
});

describe("client store — login", () => {
  it("recovers an active client when login reports an existing backend session", async () => {
    bridgeMocks.loginPassword.mockResolvedValue({ AlreadyLoggedIn: { client_id: "client-a" } });
    bridgeMocks.restoreSessions.mockResolvedValue(["client-a"]);
    bridgeMocks.getMyProfile.mockResolvedValue({
      user_id: "@alice:example.com",
      device_id: "DEVICE",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent",
      banner_url: null,
      member_card_background: null,
      member_card_background_state: "absent",
    });

    await useClientStore.getState().login("https://matrix.example", "alice", "secret");

    expect(bridgeMocks.restoreSessions).not.toHaveBeenCalled();
    expect(useClientStore.getState().isLoggedIn).toBe(true);
    expect(useClientStore.getState().clientIds).toEqual(["client-a"]);
    expect(useClientStore.getState().activeClientId).toBe("client-a");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
    expect(window.localStorage.getItem("tungstn.active_client_id")).toBe("client-a");
  });

  it("shows an error instead of silently staying on login for non-success results", async () => {
    bridgeMocks.loginPassword.mockResolvedValue("Cancelled");

    await useClientStore.getState().login("https://matrix.example", "alice", "secret");

    expect(useClientStore.getState().isLoggedIn).toBe(false);
    expect(useClientStore.getState().activeClientId).toBeNull();
    expect(useClientStore.getState().error).toBe("Login was cancelled.");
  });

  it("activates the returned client after SSO login", async () => {
    bridgeMocks.loginSso.mockResolvedValue({ Success: { client_id: "alice@matrix.org" } });
    bridgeMocks.getMyProfile.mockResolvedValue({
      user_id: "@alice:matrix.org",
      device_id: "DEVICE",
      display_name: "Alice",
      avatar_url: null,
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent",
      banner_url: null,
      member_card_background: null,
      member_card_background_state: "absent",
    });

    await useClientStore.getState().loginSso("https://matrix.org", null);

    expect(bridgeMocks.loginSso).toHaveBeenCalledWith("https://matrix.org", null, expect.any(AbortSignal), false);
    expect(useClientStore.getState().isLoggedIn).toBe(true);
    expect(useClientStore.getState().clientIds).toEqual(["alice@matrix.org"]);
    expect(useClientStore.getState().activeClientId).toBe("alice@matrix.org");
    expect(useClientStore.getState().pendingSecuritySetup).toBe("alice@matrix.org");
  });

  it("requests setup for a fresh password login and clears the request on account change", async () => {
    useClientStore.setState({ clientIds: ["B"], activeClientId: "B" });
    bridgeMocks.loginPassword.mockResolvedValue({ Success: { client_id: "A" } });
    await useClientStore.getState().login("https://matrix.example", "alice", "secret");
    expect(useClientStore.getState().pendingSecuritySetup).toBe("A");
    await useClientStore.getState().switchAccount("B");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("client store — SSO account selection and cancellation", () => {
  beforeEach(() => {
    useClientStore.setState({ isLoggedIn: true, clientIds: ["A", "B"], activeClientId: "A" });
  });

  it("selects the inactive duplicate account directly and preserves the account list", async () => {
    bridgeMocks.loginSso.mockResolvedValue({ AlreadyLoggedIn: { client_id: "B" } });
    await useClientStore.getState().loginSso("https://example.org");
    expect(useClientStore.getState().activeClientId).toBe("B");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
    expect(useClientStore.getState().clientIds).toEqual(["A", "B"]);
    expect(window.localStorage.getItem("tungstn.active_client_id")).toBe("B");
    expect(bridgeMocks.restoreSessions).not.toHaveBeenCalled();
  });

  it("rejects legacy duplicate results without guessing an account", async () => {
    bridgeMocks.loginSso.mockResolvedValue("AlreadyLoggedIn");
    await useClientStore.getState().loginSso("https://example.org");
    expect(useClientStore.getState().activeClientId).toBe("A");
    expect(useClientStore.getState().error).toContain("did not return an active account");
    expect(bridgeMocks.restoreSessions).not.toHaveBeenCalled();
  });

  it("cancels an older attempt and ignores its result when a newer sign-in wins", async () => {
    const old = deferred<import("@/core/types").LoginResult>();
    bridgeMocks.loginSso.mockReturnValueOnce(old.promise);
    const first = useClientStore.getState().loginSso("https://example.org");
    const firstSignal = bridgeMocks.loginSso.mock.calls[0]![2] as AbortSignal;
    bridgeMocks.loginSso.mockResolvedValueOnce({ Success: { client_id: "C" } });
    await useClientStore.getState().loginSso("https://example.org");
    old.resolve({ AlreadyLoggedIn: { client_id: "B" } });
    expect(await first).toBe("Cancelled");
    expect(firstSignal.aborted).toBe(true);
    expect(useClientStore.getState().activeClientId).toBe("C");
  });

  it("does not apply a late result after switching A to B to A", async () => {
    const old = deferred<import("@/core/types").LoginResult>();
    bridgeMocks.loginSso.mockReturnValue(old.promise);
    const login = useClientStore.getState().loginSso("https://example.org");
    await useClientStore.getState().switchAccount("B");
    await useClientStore.getState().switchAccount("A");
    old.resolve({ AlreadyLoggedIn: { client_id: "B" } });
    expect(await login).toBe("Cancelled");
    expect(useClientStore.getState().activeClientId).toBe("A");
  });

  it("retains cleanup failures after closing the login flow without selecting the candidate", async () => {
    const old = deferred<import("@/core/types").LoginResult>();
    bridgeMocks.loginSso.mockReturnValue(old.promise);
    const login = useClientStore.getState().loginSso("https://example.org");
    useClientStore.getState().resetTransientAuthState();
    const failure = { user_id: "@alice:example.org", device_id: "UNUSED" };
    old.resolve({ SsoCleanupFailed: failure });
    expect(await login).toBe("Cancelled");
    useClientStore.getState().resetTransientAuthState();
    expect(useClientStore.getState().ssoCleanupFailures).toEqual([failure]);
    expect(useClientStore.getState().activeClientId).toBe("A");
  });

  it("does not resurrect a client after logout invalidates a pending sign-in", async () => {
    const old = deferred<import("@/core/types").LoginResult>();
    bridgeMocks.loginSso.mockReturnValue(old.promise);
    const login = useClientStore.getState().loginSso("https://example.org");
    bridgeMocks.logout.mockResolvedValue(undefined);
    await useClientStore.getState().logout("A");
    old.resolve({ AlreadyLoggedIn: { client_id: "A" } });
    expect(await login).toBe("Cancelled");
    expect(useClientStore.getState().clientIds).toEqual(["B"]);
    expect(useClientStore.getState().activeClientId).toBe("B");
  });

  it("retains password sign-in cleanup failures after closing the flow", async () => {
    const old = deferred<import("@/core/types").LoginResult>();
    bridgeMocks.loginPassword.mockReturnValue(old.promise);
    const login = useClientStore.getState().login("https://example.org", "alice", "fixture");
    useClientStore.getState().resetTransientAuthState();
    const failure = { user_id: "@alice:example.org", device_id: "UNUSED" };
    old.resolve({ SsoCleanupFailed: failure });
    expect(await login).toBe("Cancelled");
    useClientStore.getState().resetTransientAuthState();
    expect(useClientStore.getState().ssoCleanupFailures).toEqual([failure]);
    expect(useClientStore.getState().activeClientId).toBe("A");
  });
});
