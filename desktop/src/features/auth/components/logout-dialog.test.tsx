// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClientStore } from "@/stores/client-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import type { SecurityState } from "@/core/types";
import { LogoutDialog } from "./logout-dialog";
import { LogoutCleanupNotice } from "./logout-cleanup-notice";

const bridge = vi.hoisted(() => ({ getSecurityState: vi.fn() }));
vi.mock("@/core/bridge/verification", () => bridge);

const ready: SecurityState = {
  device_verification: "verified", cross_signing_identity_exists: true,
  cross_signing_private_keys: "complete", can_verify_with_another_device: false,
  recovery: "disabled", recovery_setup: "create_key", backup: "enabled", remote_backup: "present",
};
const originalLogout = useClientStore.getState().logout;
const originalSwitch = useClientStore.getState().switchAccount;

async function click(label: string) {
  const button = Array.from(document.querySelectorAll("button")).find((entry) => entry.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => { button?.click(); });
}

describe("logout confirmation and outcomes", () => {
  let root: Root;
  let container: HTMLDivElement;
  const close = vi.fn();
  const review = vi.fn();
  const logout = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    window.localStorage.clear();
    bridge.getSecurityState.mockResolvedValue(ready);
    logout.mockResolvedValue(undefined);
    useClientStore.setState({ activeClientId: "A", clientIds: ["A", "B"], isLoggedIn: true, logoutNotices: [], logout });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    useClientStore.setState({ logout: originalLogout, switchAccount: originalSwitch, logoutNotices: [] });
    vi.restoreAllMocks();
  });

  async function renderDialog() {
    await act(async () => { root.render(createElement(LogoutDialog, { clientId: "A", displayName: "Alice", onClose: close, onReviewRecovery: review })); });
  }

  it("offers recovery despite automatic backup and keeps an explicit logout choice", async () => {
    await renderDialog();
    expect(document.body.textContent).toContain("Recovery is not ready");
    expect(document.body.textContent).toContain("does not sign you out of the browser");
    expect(logout).not.toHaveBeenCalled();
    await click("Continue to log out");
    expect(logout).toHaveBeenCalledExactlyOnceWith("A");
    expect(close).toHaveBeenCalledOnce();
  });

  it("cancels without logout and offers the correct account's recovery settings", async () => {
    const switchAccount = vi.fn(async () => { useClientStore.setState({ activeClientId: "A" }); });
    useClientStore.setState({ activeClientId: "B", switchAccount });
    await renderDialog();
    await click("Save recovery key");
    expect(switchAccount).toHaveBeenCalledExactlyOnceWith("A");
    expect(review).toHaveBeenCalledOnce();
    expect(logout).not.toHaveBeenCalled();
    await click("Cancel");
    expect(logout).not.toHaveBeenCalled();
  });

  it("keeps a load failure visible with Retry and does not treat enabled recovery as saved", async () => {
    bridge.getSecurityState.mockRejectedValueOnce(new Error("offline"));
    await renderDialog();
    expect(document.body.textContent).toContain("Recovery could not be checked");
    bridge.getSecurityState.mockResolvedValueOnce({ ...ready, recovery: "enabled", recovery_setup: "change_key" });
    await click("Retry");
    expect(document.body.textContent).toContain("does not confirm that you saved the key");
    expect(document.body.textContent).not.toContain("Recovery could not be checked");
  });

  it.each(["public-id", "replaced-id", null, undefined])("only recognizes saved acknowledgement for the current setup %s", async (keyId) => {
    window.localStorage.setItem("tungstn.recovery_saved.v1.A", "public-id");
    bridge.getSecurityState.mockResolvedValue({ ...ready, recovery: "enabled", recovery_setup: "change_key", recovery_key_id: keyId });
    await renderDialog();
    expect(document.body.textContent?.includes("You confirmed saving the current recovery key")).toBe(keyId === "public-id");
    expect(document.body.textContent?.includes("does not confirm that you saved the key")).toBe(keyId !== "public-id");
    expect(logout).not.toHaveBeenCalled();
  });

  it("never reuses another account's save acknowledgement", async () => {
    window.localStorage.setItem("tungstn.recovery_saved.v1.B", "public-id");
    bridge.getSecurityState.mockResolvedValue({ ...ready, recovery: "enabled", recovery_setup: "change_key", recovery_key_id: "public-id" });
    await renderDialog();
    expect(document.body.textContent).toContain("does not confirm that you saved the key");
  });

  it("keeps logout failure in the dialog and allows retry", async () => {
    logout.mockRejectedValueOnce(new Error("disk"));
    await renderDialog();
    await click("Continue to log out");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("Logout could not be completed");
    expect(close).not.toHaveBeenCalled();
    await click("Continue to log out");
    expect(close).toHaveBeenCalledOnce();
  });

  it("returns keyboard focus to the opener when cancelled", async () => {
    const opener = document.createElement("button");
    opener.textContent = "Log out";
    document.body.appendChild(opener);
    opener.focus();
    await act(async () => {
      root.render(createElement(LogoutDialog, {
        clientId: "A", displayName: "Alice", onReviewRecovery: review,
        onClose: () => root.render(null),
      }));
    });
    expect(document.activeElement?.textContent).toBe("Cancel");
    await click("Cancel");
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    opener.remove();
    expect(logout).not.toHaveBeenCalled();
  });

  it("ignores a late recovery result across A to B to A", async () => {
    let resolve!: (state: SecurityState) => void;
    bridge.getSecurityState.mockReturnValueOnce(new Promise<SecurityState>((done) => { resolve = done; }));
    await renderDialog();
    for (const client of ["B", "A"]) {
      await act(async () => { invalidateWorkspace(); useClientStore.setState({ activeClientId: client }); });
    }
    await act(async () => { resolve({ ...ready, recovery: "enabled", recovery_setup: "change_key" }); });
    expect(document.body.textContent).toContain("Recovery is not ready");
    expect(document.body.textContent).not.toContain("Recovery is set up");
  });

  it.each(["server", "local"])("shows the %s outcome after sign-out until dismissal", async (failure) => {
    useClientStore.setState({ isLoggedIn: false, clientIds: [], activeClientId: null, logoutNotices: [{
      client_id: "A", user_id: "@alice:example.org", device_id: "DEVICE", automatic_restore_blocked: true,
      server_revocation: failure === "server" ? "unconfirmed" : "revoked",
      local_credentials: "complete", local_store: failure === "local" ? "incomplete" : "complete",
      draftCleanupFailed: false,
    }] });
    await act(async () => { root.render(createElement(LogoutCleanupNotice)); });
    expect(document.activeElement?.textContent).toBe("Dismiss");
    expect(document.body.textContent).toContain("@alice:example.org");
    expect(document.body.textContent).toContain(failure === "server" ? "remove device DEVICE" : "Automatic sign-in is blocked");
    expect(document.body.textContent).not.toContain(failure === "local" ? "server did not confirm" : "Automatic sign-in is blocked");
    await click("Dismiss");
    expect(document.querySelector("[role=alertdialog]")).toBeNull();
  });
});
