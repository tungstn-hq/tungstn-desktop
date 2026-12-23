// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LogoutOutcome } from "@/core/types";

const mocks = vi.hoisted(() => ({ logout: vi.fn(), loginPassword: vi.fn(), removeAccountDrafts: vi.fn() }));
vi.mock("@/core/bridge/auth", () => ({ logout: mocks.logout, loginPassword: mocks.loginPassword }));
vi.mock("@/core/bridge/profile", () => ({ getMyProfile: vi.fn(async () => null) }));
vi.mock("@/features/timeline/draft-access", () => ({
  clearAccountThreadFiles: vi.fn(),
  clearMediaUploadConfigCache: vi.fn(),
  flushAllDrafts: vi.fn(), loadDraftIndex: vi.fn(), removeAccountDrafts: mocks.removeAccountDrafts,
}));

import { useClientStore } from "./client-store";
import { useNavigationStore } from "@/features/navigation/navigation-store";
import { useNavigationMemoryStore } from "./navigation-memory-store";
import { useRoomOrderStore } from "./room-order-store";
import { useRemoteParticipantAudioPreferenceStore } from "@/features/voice/audio-preference-access";
import { useTrustedVoiceFocusStore } from "@/features/voice/trusted-focus-access";

const complete: LogoutOutcome = {
  client_id: "A", user_id: "@alice:example.org", device_id: "DEVICE", automatic_restore_blocked: true,
  server_revocation: "revoked", local_credentials: "complete", local_store: "complete",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.logout.mockResolvedValue(complete);
  mocks.removeAccountDrafts.mockResolvedValue(undefined);
  useClientStore.getState().resetTransientAuthState();
  useClientStore.setState({
    activeClientId: "A", clientIds: ["A", "B"], isLoggedIn: true,
    myProfile: null, logoutNotices: [],
  });
});

describe("renderer cleanup", () => {
  it.each(["logout", "hard invalidation"])("clears only retired account data on %s", async reason => {
    const clientId = "retired-account";
    const other = "remaining-account";
    const roomId = "!private:example.org";
    const contact = "@private:example.org";
    useClientStore.setState({ clientIds: [clientId, other], activeClientId: clientId, isRestoring: false });
    useNavigationStore.setState({ views: { [clientId]: { kind: "room", roomId, context: { spaceId: null, otherRooms: false } }, [other]: { kind: "inbox" } } });
    useNavigationMemoryStore.getState().rememberRoom({ clientId, kind: "home" }, roomId);
    useRoomOrderStore.setState({ orderBySpace: { [clientId + ":home"]: [roomId], [other + ":home"]: ["!kept:example.org"], home: [roomId] },
      spaceOrder: [roomId], spaceOrderByAccount: { [clientId]: [roomId] } });
    useRemoteParticipantAudioPreferenceStore.getState().setMuted(clientId, contact, true);
    useTrustedVoiceFocusStore.getState().trustOrigin(clientId, "https://focus-retired.example.org");
    useTrustedVoiceFocusStore.getState().trustOrigin(other, "https://focus-kept.example.org");
    localStorage.setItem('tungstn-position:' + JSON.stringify([clientId, roomId, "$thread"]), "$event");
    for (const prefix of ["tungstn.recovery_saved.v1.", "tungstn.security_setup.v1."]) localStorage.setItem(prefix + clientId, "$key");
    localStorage.setItem("emoji-mart.frequently", '{"room-private":2,"grinning":1}');
    localStorage.setItem("emoji-mart.last", '"room-private"');

    if (reason === "logout") {
      mocks.logout.mockResolvedValue({ ...complete, client_id: clientId });
      await useClientStore.getState().logout(clientId);
    } else useClientStore.getState().applySessionInvalidated(clientId, false, "Revoked");

    const payload = Array.from({ length: localStorage.length }, (_, i) => {
      const key = localStorage.key(i)!;
      return [key, localStorage.getItem(key)];
    }).flat().join(" ");
    for (const secret of [clientId, roomId, contact, "$thread", "$event", "$key", "room-private", "focus-retired.example.org"]) {
      expect(payload).not.toContain(secret);
    }
    expect(payload).toContain("!kept:example.org");
    expect(payload).toContain("grinning");
    expect(useNavigationStore.getState().views).toEqual({ [other]: { kind: "inbox" } });
    expect(useRemoteParticipantAudioPreferenceStore.getState().preferencesByAccount[clientId]).toBeUndefined();
    expect(useTrustedVoiceFocusStore.getState().originsByAccount[clientId]).toBeUndefined();
    expect(useTrustedVoiceFocusStore.getState().originsByAccount[other]).toEqual(["https://focus-kept.example.org"]);
  });

  it("clears local storage when the last account retires", async () => {
    useClientStore.setState({ clientIds: ["A"], isRestoring: false, restoreNeedsRetry: false });
    localStorage.setItem("device-preference", "value");
    await useClientStore.getState().logout("A");
    expect(localStorage.length).toBe(0);
  });
});

describe("explicit logout", () => {
  it("removes only the target, selects the remaining account, and coalesces repeated clicks", async () => {
    const result = deferred<LogoutOutcome>();
    mocks.logout.mockReturnValueOnce(result.promise);
    const first = useClientStore.getState().logout("A");
    const second = useClientStore.getState().logout("A");
    expect(mocks.logout).toHaveBeenCalledTimes(1);
    result.resolve(complete);
    await Promise.all([first, second]);
    expect(useClientStore.getState()).toMatchObject({ activeClientId: "B", clientIds: ["B"], isLoggedIn: true, logoutNotices: [] });
    expect(mocks.removeAccountDrafts).toHaveBeenCalledExactlyOnceWith("A", false);
  });

  it("retains an explicit server warning after the last account has signed out", async () => {
    useClientStore.setState({ clientIds: ["A"] });
    mocks.logout.mockResolvedValueOnce({ ...complete, server_revocation: "unconfirmed" });
    await useClientStore.getState().logout("A");
    expect(useClientStore.getState()).toMatchObject({ activeClientId: null, clientIds: [], isLoggedIn: false });
    const [notice] = useClientStore.getState().logoutNotices;
    if (!notice) throw new Error("expected logout warning");
    expect(notice).toMatchObject({ server_revocation: "unconfirmed", local_store: "complete" });
    useClientStore.getState().resetTransientAuthState();
    expect(useClientStore.getState().logoutNotices).toEqual([notice]);
    useClientStore.getState().dismissLogoutNotice(notice);
    expect(useClientStore.getState().logoutNotices).toEqual([]);
  });

  it("reports local store and draft deletion failures without claiming remote failure", async () => {
    mocks.logout.mockResolvedValueOnce({ ...complete, local_store: "incomplete" });
    mocks.removeAccountDrafts.mockRejectedValueOnce(new Error("disk unavailable"));
    await useClientStore.getState().logout("A");
    expect(useClientStore.getState().logoutNotices[0]).toMatchObject({ server_revocation: "revoked", local_store: "incomplete", draftCleanupFailed: true });
    expect(useClientStore.getState().clientIds).toEqual(["B"]);
  });

  it("leaves the account available if logout was rejected before commit", async () => {
    mocks.logout.mockRejectedValueOnce(new Error("cannot record sign-out"));
    await expect(useClientStore.getState().logout("A")).rejects.toThrow("cannot record sign-out");
    expect(useClientStore.getState().clientIds).toEqual(["A", "B"]);
    expect(mocks.removeAccountDrafts).not.toHaveBeenCalled();
    await useClientStore.getState().logout("A");
    expect(useClientStore.getState().clientIds).toEqual(["B"]);
  });

  it("does not clear a newly signed-in generation when an old logout result arrives", async () => {
    const old = deferred<LogoutOutcome>();
    mocks.logout.mockReturnValueOnce(old.promise);
    const logout = useClientStore.getState().logout("A");
    mocks.loginPassword.mockResolvedValueOnce({ Success: { client_id: "A" } });
    await useClientStore.getState().login("https://example.org", "alice", "fixture");
    old.resolve(complete);
    await logout;
    expect(useClientStore.getState()).toMatchObject({ activeClientId: "A", clientIds: ["A", "B"], isLoggedIn: true });
    expect(mocks.removeAccountDrafts).not.toHaveBeenCalled();
  });

  it("does not coalesce a new session's logout into the old session's pending request", async () => {
    const old = deferred<LogoutOutcome>();
    const current = deferred<LogoutOutcome>();
    mocks.logout.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const first = useClientStore.getState().logout("A");
    mocks.loginPassword.mockResolvedValueOnce({ Success: { client_id: "A" } });
    await useClientStore.getState().login("https://example.org", "alice", "fixture");
    const second = useClientStore.getState().logout("A");
    expect(mocks.logout).toHaveBeenCalledTimes(2);
    old.resolve(complete);
    await first;
    const repeated = useClientStore.getState().logout("A");
    expect(mocks.logout).toHaveBeenCalledTimes(2);
    current.resolve(complete);
    await Promise.all([second, repeated]);
    expect(useClientStore.getState().clientIds).toEqual(["B"]);
    expect(mocks.removeAccountDrafts).toHaveBeenCalledExactlyOnceWith("A", false);
  });

  it.each([null, { server_revocation: "future", local_credentials: "future", local_store: "future" }])(
    "does not claim successful cleanup from an old or unknown outcome: %j", async (result) => {
      mocks.logout.mockResolvedValueOnce(result);
      await useClientStore.getState().logout("A");
      expect(useClientStore.getState().logoutNotices[0]).toMatchObject({ server_revocation: "unconfirmed", local_credentials: "unknown", local_store: "unknown" });
    },
  );
});
