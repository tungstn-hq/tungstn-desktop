// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityState } from "@/core/types";
import { SecuritySetupHost } from "@/features/verification";
import { useClientStore } from "@/stores/client-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import { EncryptedMessage } from "./encrypted-message";

const bridge = vi.hoisted(() => ({
  getSecurityState: vi.fn(), enableRecovery: vi.fn(), changeRecoveryKey: vi.fn(),
  recoverWithRecoveryKey: vi.fn(), requestSelfVerification: vi.fn(),
  getVerificationSessions: vi.fn(), confirmSasVerification: vi.fn(),
  mismatchSasVerification: vi.fn(), cancelVerification: vi.fn(),
  resetIdentity: vi.fn(), continueResetIdentityWithPassword: vi.fn(),
  continueResetIdentityOauth: vi.fn(), cancelResetIdentity: vi.fn(),
}));
vi.mock("@/core/bridge/verification", () => bridge);

const ready: SecurityState = {
  device_verification: "verified", cross_signing_identity_exists: true,
  can_verify_with_another_device: false, cross_signing_private_keys: "complete",
  recovery: "enabled", backup: "enabled", remote_backup: "present",
  recovery_setup: "change_key", recovery_key_id: "public-id",
};

function assertNoSecurityMutations() {
  for (const [name, operation] of Object.entries(bridge)) {
    if (!name.startsWith("get")) expect(operation, name).not.toHaveBeenCalled();
  }
}

describe("Encrypted message with the real shared setup entry point", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.resetAllMocks();
    invalidateWorkspace();
    resetRegisteredActiveWorkspaceState();
    useClientStore.setState({ activeClientId: "A", pendingSecuritySetup: null });
    bridge.getSecurityState.mockResolvedValue(ready);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    resetRegisteredActiveWorkspaceState();
    useClientStore.setState({ activeClientId: null });
  });

  async function render(clientId = "A") {
    await act(async () => {
      root.render(<>
        <EncryptedMessage clientId={clientId} content={{
          type: "Encrypted", cause: "own_device_unverified", reason: "private SDK diagnostic",
        }} />
        <SecuritySetupHost />
      </>);
    });
  }

  async function review() {
    const opener = container.querySelector("button")!;
    await act(async () => { opener.click(); });
    return opener;
  }

  it("rejects an inactive account without fetching or mutating security", async () => {
    await render("B");
    await review();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(bridge.getSecurityState).not.toHaveBeenCalled();
    assertNoSecurityMutations();
  });

  it("uses fresh capabilities instead of treating a historical failure as current device state", async () => {
    let resolve!: (state: SecurityState) => void;
    bridge.getSecurityState.mockReturnValueOnce(new Promise<SecurityState>((done) => { resolve = done; }));
    await render();
    expect(bridge.getSecurityState).not.toHaveBeenCalled();
    const opener = await review();
    expect(bridge.getSecurityState).toHaveBeenCalledExactlyOnceWith("A");
    expect(document.body.textContent).not.toContain("Use another device");
    assertNoSecurityMutations();
    await act(async () => { resolve(ready); });
    expect(document.body.textContent).toContain("This device is ready for encrypted chats");
    expect(document.body.textContent).not.toContain("Use another device");
    expect(document.body.textContent).not.toContain("private SDK diagnostic");
    assertNoSecurityMutations();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    await review();
    expect(bridge.getSecurityState).toHaveBeenCalledTimes(2);
    assertNoSecurityMutations();
  });

  it("discards a pending capability response after switching accounts", async () => {
    let resolve!: (state: SecurityState) => void;
    bridge.getSecurityState.mockReturnValueOnce(new Promise<SecurityState>((done) => { resolve = done; }));
    await render();
    await review();
    await act(async () => {
      invalidateWorkspace();
      resetRegisteredActiveWorkspaceState();
      useClientStore.setState({ activeClientId: "B" });
      resolve(ready);
    });
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await review();
    expect(bridge.getSecurityState).toHaveBeenCalledExactlyOnceWith("A");
    assertNoSecurityMutations();
  });
});
