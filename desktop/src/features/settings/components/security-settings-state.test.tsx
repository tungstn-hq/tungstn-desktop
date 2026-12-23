// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IdentityResetResult, RecoveryKeyCreationResult, SecurityState } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { SecuritySetupHost } from "@/features/verification";
import { SecuritySettings } from "./security-settings";

const bridge = vi.hoisted(() => ({
  getSecurityState: vi.fn(),
  getDevices: vi.fn(),
  enableRecovery: vi.fn(),
  resetIdentity: vi.fn(),
}));
vi.mock("@/core/bridge/verification", () => bridge);

const initial: SecurityState = {
  device_verification: "verified",
  can_verify_with_another_device: false,
  cross_signing_identity_exists: true,
  cross_signing_private_keys: "complete",
  recovery: "disabled",
  backup: "enabled",
  remote_backup: "present",
  recovery_setup: "create_key",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function click(label: string) {
  const button = Array.from(document.body.querySelectorAll("button"))
    .find((candidate) => candidate.textContent === label && !candidate.closest('[aria-hidden="true"]'));
  expect(button, `button ${label}`).toBeDefined();
  await act(async () => { button?.click(); });
}

async function select(clientId: string) {
  await act(async () => {
    invalidateWorkspace();
    useClientStore.setState({ activeClientId: clientId });
  });
}

describe("Security settings recovery state", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.resetAllMocks();
    bridge.getSecurityState.mockResolvedValue(initial);
    bridge.getDevices.mockResolvedValue([]);
    invalidateWorkspace();
    useClientStore.setState({ activeClientId: "A", clientIds: ["A", "B"], isLoggedIn: true, pendingSecuritySetup: null });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });

  it("keeps load failures visible and lets Retry obtain fresh capabilities", async () => {
    bridge.getSecurityState.mockRejectedValueOnce(new Error("Connection unavailable"));
    await act(async () => { root.render(createElement(() => <><SecuritySettings /><SecuritySetupHost /></>)); });
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Connection unavailable");
    expect(container.textContent).not.toContain("Save recovery key");
    await click("Retry");
    expect(container.textContent).not.toContain("Connection unavailable");
    expect(container.textContent).toContain("Save recovery key");
  });

  it("distinguishes an active check from failure and keeps the settings search target visible", async () => {
    const check = deferred<SecurityState>();
    bridge.getSecurityState.mockReturnValueOnce(check.promise);
    await act(async () => { root.render(<SecuritySettings />); });
    expect(container.querySelector('[data-setting-id="setting-account.encryption"]')).not.toBeNull();
    expect(container.querySelector("[role=status]")?.textContent).toContain("Checking this device");
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(container.textContent).not.toContain("Save recovery key");
    await act(async () => { check.resolve(initial); });
    expect(container.textContent).not.toContain("Checking this device");
    expect(container.textContent).toContain("Save recovery key");
    expect(container.textContent).not.toContain("Encrypted identity");
    await click("Security details");
    expect(container.textContent).toContain("Encrypted identity");
  });

  it("keeps routine management secondary and details within the settings task", async () => {
    bridge.getSecurityState.mockResolvedValue({ ...initial, recovery: "enabled", recovery_setup: "change_key" });
    await act(async () => { root.render(<><SecuritySettings /><SecuritySetupHost /></>); });
    expect(container.textContent).toContain("This device is ready");
    expect(container.textContent).toContain("Recovery is set up");
    expect(container.textContent).not.toContain("Review device setup");
    await click("View recovery key options");
    await click("Security details");
    expect(document.querySelector("[role=dialog]")?.textContent).toMatch(/Message backup/i);
    await click("Back");
    expect(document.activeElement?.textContent).toBe("Security details");
    expect(document.querySelector("[role=dialog]")?.textContent).toContain("Replace recovery key");
    await click("Done");
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("ignores a late capability response after switching A to B to A", async () => {
    const old = deferred<SecurityState>();
    bridge.getSecurityState.mockReturnValueOnce(old.promise);
    await act(async () => { root.render(createElement(() => <><SecuritySettings /><SecuritySetupHost /></>)); });
    await select("B");
    await select("A");
    await act(async () => {
      old.resolve({ ...initial, recovery_setup: "change_key", recovery: "enabled" });
    });
    expect(container.textContent).toContain("Save recovery key");
    expect(container.textContent).not.toContain("View recovery key options");
  });

  it("does not show an old account's generated key in a new recovery flow", async () => {
    const old = deferred<RecoveryKeyCreationResult>();
    bridge.enableRecovery.mockReturnValueOnce(old.promise);
    await act(async () => { root.render(createElement(() => <><SecuritySettings /><SecuritySetupHost /></>)); });
    await click("Save recovery key");
    await click("Create recovery key");
    expect(bridge.enableRecovery).toHaveBeenCalledWith("A");
    await select("B");
    await select("A");
    await click("Save recovery key");
    await act(async () => { old.resolve({ recovery_key: "SYNTHETIC OLD KEY" }); });
    expect(document.querySelector("#new-recovery-key")).toBeNull();
    expect(document.body.textContent).toContain("Create recovery key");
  });

  it("does not apply a stale reset authentication challenge to a new account generation", async () => {
    const old = deferred<IdentityResetResult>();
    bridge.getSecurityState.mockResolvedValue({ ...initial, device_verification: "unverified", can_verify_with_another_device: true, cross_signing_private_keys: "missing", recovery_setup: "verify_device" });
    bridge.resetIdentity.mockReturnValue(old.promise);
    await act(async () => { root.render(createElement(() => <><SecuritySettings /><SecuritySetupHost /></>)); });
    await click("Confirm this device");
    await click("I can't access my other devices");
    await click("I don't have my recovery key");
    await click("Continue to reset");
    await click("Reset encrypted identity");
    await select("B");
    await select("A");
    await click("Confirm this device");
    await click("I can't access my other devices");
    await act(async () => { old.resolve({ type: "oauth_required", approval_url: "https://example.test/old-approval", session: null }); });
    expect(document.body.textContent).not.toContain("Open approval page");
    expect(document.body.textContent).toContain("I don't have my recovery key");
    expect(bridge.resetIdentity).toHaveBeenCalledExactlyOnceWith("A");
  });
});
