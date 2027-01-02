// @vitest-environment happy-dom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceInfo, SecurityState, VerificationSession } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { useVerificationStore } from "@/features/verification";
import { SecuritySettings } from "./security-settings";
import type * as Panels from "./security-settings-panels";
import type * as Dialogs from "./security-settings-dialogs";

const bridge = vi.hoisted(() => ({
  getSecurityState: vi.fn(), getDevices: vi.fn(), changePassword: vi.fn(),
  deleteDevice: vi.fn(), cleanupAllOtherSessions: vi.fn(),
  requestDeviceVerification: vi.fn(), getVerificationSessions: vi.fn(),
}));
const rendered = vi.hoisted(() => ({
  sessions: null as ComponentProps<typeof Panels.SecuritySessionsPanel> | null,
  encryption: null as ComponentProps<typeof Panels.SecurityEncryptionPanel> | null,
  password: null as ComponentProps<typeof Dialogs.ChangePasswordDialog> | null,
  removal: null as ComponentProps<typeof Dialogs.RemoveSessionDialog> | null,
  cleanup: null as ComponentProps<typeof Dialogs.SessionCleanupDialog> | null,
}));
vi.mock("@/core/bridge/verification", () => bridge);
vi.mock("./security-settings-panels", async (importOriginal) => {
  const actual = await importOriginal<typeof Panels>();
  return {
    ...actual,
    SecuritySessionsPanel: (props: ComponentProps<typeof Panels.SecuritySessionsPanel>) => {
      rendered.sessions = props;
      return createElement(actual.SecuritySessionsPanel, props);
    },
    SecurityEncryptionPanel: (props: ComponentProps<typeof Panels.SecurityEncryptionPanel>) => {
      rendered.encryption = props;
      return createElement(actual.SecurityEncryptionPanel, props);
    },
  };
});
vi.mock("@/core/bridge/auth", () => bridge);
vi.mock("@/hooks/use-password-strength", () => ({
  usePasswordStrength: () => ({ score: 4, label: "strong", isStrong: true, feedback: [] }),
}));
vi.mock("./security-settings-dialogs", async (importOriginal) => {
  const actual = await importOriginal<typeof Dialogs>();
  return {
    ...actual,
    ChangePasswordDialog: (props: ComponentProps<typeof Dialogs.ChangePasswordDialog>) => {
      rendered.password = props;
      return createElement(actual.ChangePasswordDialog, props);
    },
    RemoveSessionDialog: (props: ComponentProps<typeof Dialogs.RemoveSessionDialog>) => {
      rendered.removal = props;
      return createElement(actual.RemoveSessionDialog, props);
    },
    SessionCleanupDialog: (props: ComponentProps<typeof Dialogs.SessionCleanupDialog>) => {
      rendered.cleanup = props;
      return createElement(actual.SessionCleanupDialog, props);
    },
  };
});

const security: SecurityState = {
  device_verification: "verified", can_verify_with_another_device: true,
  cross_signing_identity_exists: true, cross_signing_private_keys: "complete",
  recovery: "enabled", backup: "enabled", remote_backup: "present", recovery_setup: "change_key",
};
const device: DeviceInfo = {
  device_id: "OTHER", display_name: "Test laptop", is_current: false,
  last_seen_ts: 1, last_seen_ip: null, verification_state: "unverified",
};
const session: VerificationSession = {
  client_id: "A", flow: { other_user_id: "@test:example.test", flow_id: "flow" },
  direction: "outgoing", other_device_id: "OTHER", is_self_verification: true,
  room_id: null, event_id: null, sequence: 1,
  state: { phase: "requested", supported_methods: ["m.sas.v1"], available_actions: ["cancel"] },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function modal() { return document.querySelector('[role="dialog"], [role="alertdialog"]')!; }
function button(label: string, within: ParentNode = document.body) {
  const result = [...within.querySelectorAll("button")].find((node) =>
    (node.textContent === label || node.getAttribute("aria-label") === label)
    && !node.closest('[aria-hidden="true"]'));
  expect(result, label).toBeDefined();
  return result!;
}
async function click(label: string, within?: ParentNode) {
  await act(async () => { button(label, within).click(); });
}
async function fill(id: string, value: string) {
  await act(async () => {
    const input = document.getElementById(id) as HTMLInputElement;
    expect(input).not.toBeNull();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function changeAccount(kind: "A-B-A" | "replace" | "logout") {
  await act(async () => {
    invalidateWorkspace();
    useClientStore.setState({ activeClientId: kind === "replace" ? "A" : kind === "logout" ? null : "B" });
  });
  if (kind === "A-B-A") await act(async () => {
    invalidateWorkspace();
    useClientStore.setState({ activeClientId: "A" });
  });
}
async function openPassword() {
  await click("Change account password");
  await fill("account-current-password", "synthetic-current");
  await fill("account-new-password", "synthetic-new");
  await fill("account-confirm-new-password", "synthetic-new");
}
async function openRemoval() {
  await click("Sign out Test laptop");
  await fill("session-delete-password", "synthetic-password");
}
async function openCleanup() {
  await click("Sign out the other session (1)");
  await fill("other-session-cleanup-password", "synthetic-password");
}

describe("security administration lifetime and recovery", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(async () => {
    vi.resetAllMocks();
    bridge.getSecurityState.mockResolvedValue(security);
    bridge.getDevices.mockResolvedValue([device]);
    bridge.getVerificationSessions.mockResolvedValue([session]);
    bridge.requestDeviceVerification.mockResolvedValue(session.flow);
    useVerificationStore.getState().reset();
    invalidateWorkspace();
    useClientStore.setState({ activeClientId: "A", clientIds: ["A", "B"], isLoggedIn: true });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });
  const render = async () => { await act(async () => { root.render(<SecuritySettings />); }); };

  it("stops a failed session spinner and retries only that section", async () => {
    bridge.getDevices.mockRejectedValueOnce(new Error("Cannot load sessions"));
    await render();
    expect(container.textContent).not.toContain("Loading sessions");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Cannot load sessions");
    expect(container.textContent).toContain("Recovery is set up");
    await click("Retry");
    expect(container.textContent).toContain("Test laptop");
    expect(container.textContent).not.toContain("Cannot load sessions");
    expect(bridge.getSecurityState).toHaveBeenCalledTimes(1);
  });

  it.each(["A-B-A", "replace"] as const)("discards old device success and errors after %s", async (transition) => {
    const old = deferred<DeviceInfo[]>();
    bridge.getDevices.mockReturnValueOnce(old.promise);
    await render();
    await changeAccount(transition);
    await act(async () => { old.resolve([{ ...device, display_name: "Obsolete device" }]); });
    expect(container.textContent).toContain("Test laptop");
    expect(container.textContent).not.toContain("Obsolete device");
    const stale = deferred<DeviceInfo[]>();
    bridge.getDevices.mockReturnValueOnce(stale.promise);
    await changeAccount("replace");
    await changeAccount(transition);
    await act(async () => { stale.reject(new Error("Obsolete failure")); });
    expect(container.textContent).not.toContain("Obsolete failure");
    expect(container.textContent).toContain("Test laptop");
  });

  it.each(["A-B-A", "replace", "logout"] as const)("clears secrets, targets and retained actions after %s", async (transition) => {
    await render();
    await openPassword();
    const oldPassword = rendered.password!;
    await changeAccount(transition);
    expect(modal()).toBeNull();
    expect(rendered.password?.state.currentPassword).toBe("");
    expect(rendered.password?.state.newPassword).toBe("");
    expect(rendered.password?.state.newPasswordConfirm).toBe("");
    await act(async () => { oldPassword.actions.onSubmit(); });
    expect(bridge.changePassword).not.toHaveBeenCalled();
    if (transition === "logout") await changeAccount("replace");
    await openRemoval();
    const oldRemoval = rendered.removal!;
    await changeAccount(transition);
    expect(modal()).toBeNull();
    expect(rendered.removal?.device).toBeNull();
    expect(rendered.removal?.password).toBe("");
    await act(async () => { oldRemoval.onConfirm(); });
    expect(bridge.deleteDevice).not.toHaveBeenCalled();
    if (transition === "logout") await changeAccount("replace");
    await openCleanup();
    const oldCleanup = rendered.cleanup!;
    await changeAccount(transition);
    expect(modal()).toBeNull();
    expect(rendered.cleanup?.password).toBe("");
    await act(async () => { oldCleanup.onConfirm(); });
    expect(bridge.cleanupAllOtherSessions).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"] as const)("ignores late password %s without changing a new dialog", async (outcome) => {
    const old = deferred<void>();
    bridge.changePassword.mockReturnValueOnce(old.promise);
    await render();
    await openPassword();
    await click("Change password", modal());
    await changeAccount("A-B-A");
    await openPassword();
    await act(async () => {
      if (outcome === "resolve") old.resolve();
      else old.reject(new Error("Old password failure"));
    });
    expect(modal()).not.toBeNull();
    expect((document.getElementById("account-new-password") as HTMLInputElement).value).toBe("synthetic-new");
    expect(document.body.textContent).not.toContain("Password changed.");
    expect(document.body.textContent).not.toContain("Old password failure");
  });

  it.each(["removal", "cleanup"] as const)("keeps %s failures in context and supports retry, cancel and focus return", async (kind) => {
    const call = kind === "removal" ? bridge.deleteDevice : bridge.cleanupAllOtherSessions;
    call.mockRejectedValueOnce(new Error("Authentication rejected"));
    await render();
    const opener = button(kind === "removal" ? "Sign out Test laptop" : "Sign out the other session (1)");
    await act(async () => { opener.focus(); });
    await (kind === "removal" ? openRemoval() : openCleanup());
    await click(kind === "removal" ? "Sign out device" : "Sign out all other sessions", modal());
    expect(modal().querySelector('[role="alert"]')?.textContent).toBe("Authentication rejected");
    expect(container.textContent).not.toContain("Authentication rejected");
    const input = modal().querySelector("input")!;
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe("Authentication rejected");
    await click("Cancel", modal());
    expect(modal()).toBeNull();
    await act(async () => {
      await vi.waitFor(() => { expect(document.activeElement === opener).toBe(true); });
    });
    await (kind === "removal" ? openRemoval() : openCleanup());
    expect(modal().querySelector('[role="alert"]')).toBeNull();
    call.mockRejectedValueOnce(new Error("Connection failed"));
    await click(kind === "removal" ? "Sign out device" : "Sign out all other sessions", modal());
    await click("Retry", modal());
    expect(call).toHaveBeenCalledTimes(3);
    expect(modal()).toBeNull();
    expect(bridge.getDevices).toHaveBeenCalledTimes(2);
  });

  it.each(["removal", "cleanup"] as const)("ignores late %s success after same-account replacement", async (kind) => {
    const pending = deferred<void>();
    (kind === "removal" ? bridge.deleteDevice : bridge.cleanupAllOtherSessions).mockReturnValueOnce(pending.promise);
    await render();
    await (kind === "removal" ? openRemoval() : openCleanup());
    await click(kind === "removal" ? "Sign out device" : "Sign out all other sessions", modal());
    await changeAccount("replace");
    await (kind === "removal" ? openRemoval() : openCleanup());
    const readCount = bridge.getDevices.mock.calls.length;
    await act(async () => { pending.resolve(); });
    expect(modal()).not.toBeNull();
    expect(modal().querySelector("input")?.value).toBe("synthetic-password");
    expect(bridge.getDevices).toHaveBeenCalledTimes(readCount);
  });

  it("dispatches one password change for repeated submissions and clears its success on replacement", async () => {
    const pending = deferred<void>();
    bridge.changePassword.mockReturnValue(pending.promise);
    await render();
    await openPassword();
    const submit = rendered.password!.actions.onSubmit;
    await act(async () => { submit(); submit(); });
    expect(bridge.changePassword).toHaveBeenCalledExactlyOnceWith("A", "synthetic-current", "synthetic-new");
    await act(async () => { pending.resolve(); });
    expect(container.textContent).toContain("Password changed.");
    await changeAccount("replace");
    expect(container.textContent).not.toContain("Password changed.");
  });

  it("ignores a late verification request and never restores it for a later account visit", async () => {
    const pending = deferred<typeof session.flow>();
    bridge.requestDeviceVerification.mockReturnValueOnce(pending.promise);
    await render();
    await click("Verify device");
    await changeAccount("A-B-A");
    await act(async () => { pending.resolve(session.flow); });
    expect(container.textContent).toContain("Test laptop");
    expect(bridge.getVerificationSessions).not.toHaveBeenCalled();
  });

  it("retains a committed verification flow after failed hydration and offers Retry and Back", async () => {
    bridge.getVerificationSessions.mockRejectedValue(new Error("Restoration offline"));
    await render();
    await click("Verify device");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Restoration offline");
    expect(container.textContent).not.toContain("Restoring verification state");
    bridge.getVerificationSessions.mockResolvedValue([]);
    await click("Retry");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("could not be restored");
    bridge.getVerificationSessions.mockResolvedValue([{ ...session, state: { phase: "done" } }]);
    await click("Retry");
    expect(container.textContent).toContain("Verification Complete");
    expect(bridge.requestDeviceVerification).toHaveBeenCalledTimes(1);
    await click("Done");
    expect(container.textContent).toContain("Test laptop");
  });

  it("allows Back while restoration is pending and ignores its late completion", async () => {
    const pending = deferred<VerificationSession[]>();
    bridge.getVerificationSessions.mockResolvedValueOnce([]).mockReturnValueOnce(pending.promise);
    await render();
    await click("Verify device");
    expect(container.textContent).toContain("Restoring verification state");
    await click("Back");
    await act(async () => { pending.resolve([]); });
    expect(container.textContent).toContain("Test laptop");
    expect(container.textContent).not.toContain("could not be restored");
  });

  it.each(["resolve", "reject"] as const)("independent: newest device and security refresh beats older %s", async (outcome) => {
    await render();
    const oldDevices = deferred<DeviceInfo[]>();
    const oldSecurity = deferred<SecurityState>();
    bridge.getDevices.mockReturnValueOnce(oldDevices.promise).mockResolvedValueOnce([{ ...device, display_name: "Newest laptop" }]);
    bridge.getSecurityState.mockReturnValueOnce(oldSecurity.promise).mockResolvedValueOnce({ ...security, backup: "downloading" });
    await act(async () => { rendered.sessions!.onRetry(); rendered.encryption!.onRefresh(); });
    await act(async () => { rendered.sessions!.onRetry(); rendered.encryption!.onRefresh(); });
    expect(container.textContent).toContain("Newest laptop");
    expect(container.textContent).toContain("Older encrypted messages are still being restored");
    await act(async () => {
      if (outcome === "resolve") { oldDevices.resolve([{ ...device, display_name: "Obsolete laptop" }]); oldSecurity.resolve(security); }
      else { oldDevices.reject(new Error("Obsolete device error")); oldSecurity.reject(new Error("Obsolete security error")); }
    });
    expect(container.textContent).toContain("Newest laptop");
    expect(container.textContent).toContain("Older encrypted messages are still being restored");
    expect(container.textContent).not.toContain("Obsolete");
    expect(container.textContent).not.toContain("Loading sessions");
  });

  it.each(["password", "removal", "cleanup"] as const)("independent: retained %s dispatch is inert after unmount and same-generation remount", async (kind) => {
    await render();
    await (kind === "password" ? openPassword() : kind === "removal" ? openRemoval() : openCleanup());
    const submit = kind === "password" ? rendered.password!.actions.onSubmit : kind === "removal" ? rendered.removal!.onConfirm : rendered.cleanup!.onConfirm;
    const oldSessions = rendered.sessions!;
    const oldEncryption = rendered.encryption!;
    await act(async () => { root.render(null); });
    await render();
    const reads = bridge.getDevices.mock.calls.length;
    const securityReads = bridge.getSecurityState.mock.calls.length;
    await act(async () => { submit(); oldSessions.onRetry(); oldSessions.onVerifyDevice("OTHER"); oldEncryption.onRefresh(); });
    expect(bridge.changePassword).not.toHaveBeenCalled();
    expect(bridge.deleteDevice).not.toHaveBeenCalled();
    expect(bridge.cleanupAllOtherSessions).not.toHaveBeenCalled();
    expect(bridge.requestDeviceVerification).not.toHaveBeenCalled();
    expect(bridge.getDevices).toHaveBeenCalledTimes(reads);
    expect(bridge.getSecurityState).toHaveBeenCalledTimes(securityReads);
    expect(modal()).toBeNull();
  });

  it.each(["removal", "cleanup"] as const)("independent: late %s failure after A-B-A cannot enter newly opened dialog", async (kind) => {
    const pending = deferred<void>();
    (kind === "removal" ? bridge.deleteDevice : bridge.cleanupAllOtherSessions).mockReturnValueOnce(pending.promise);
    await render();
    await (kind === "removal" ? openRemoval() : openCleanup());
    await click(kind === "removal" ? "Sign out device" : "Sign out all other sessions", modal());
    await changeAccount("A-B-A");
    await (kind === "removal" ? openRemoval() : openCleanup());
    await act(async () => { pending.reject(new Error("Retired authentication failure")); });
    expect(modal()).not.toBeNull();
    expect(modal().querySelector("input")?.value).toBe("synthetic-password");
    expect(document.body.textContent).not.toContain("Retired authentication failure");
  });

  it("independent: slow initial hydration immediately exposes restoration Back without another request", async () => {
    const pending = deferred<VerificationSession[]>();
    bridge.getVerificationSessions.mockReturnValue(pending.promise);
    await render();
    await click("Verify device");
    expect(container.textContent).toContain("Restoring verification state");
    expect(bridge.requestDeviceVerification).toHaveBeenCalledTimes(1);
    await click("Back");
    expect(container.textContent).toContain("Test laptop");
    await act(async () => { pending.reject(new Error("Old restoration failure")); });
    expect(container.textContent).toContain("Test laptop");
    expect(container.textContent).not.toContain("Old restoration failure");
  });
});
