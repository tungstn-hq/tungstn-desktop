// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QrLoginContinuation } from "@/generated/bindings";
import { useClientStore } from "@/stores/client-store";
import { SecuritySetupHost } from "@/features/verification";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import QrLoginFlow from "./qr-login-flow";

const bridge = vi.hoisted(() => ({
  beginQrLogin: vi.fn(), qrLoginStatus: vi.fn(), submitQrLoginCode: vi.fn(),
  cancelQrLogin: vi.fn(), continueQrLogin: vi.fn(),
}));
vi.mock("@/core/bridge/qr-login", () => bridge);
vi.mock("@/core/bridge/profile", () => ({ getMyProfile: vi.fn().mockResolvedValue(null) }));
const security = vi.hoisted(() => ({
  getSecurityState: vi.fn(), enableRecovery: vi.fn(), changeRecoveryKey: vi.fn(),
  recoverWithRecoveryKey: vi.fn(), requestSelfVerification: vi.fn(),
  getVerificationSessions: vi.fn(), confirmSasVerification: vi.fn(),
  mismatchSasVerification: vi.fn(), cancelVerification: vi.fn(),
  resetIdentity: vi.fn(), continueResetIdentityWithPassword: vi.fn(),
  continueResetIdentityOauth: vi.fn(), cancelResetIdentity: vi.fn(),
}));
vi.mock("@/core/bridge/verification", () => security);

let container: HTMLDivElement;
let root: Root;
let visibility: PropertyDescriptor | undefined;

beforeEach(() => {
  bridge.beginQrLogin.mockReset().mockResolvedValue("attempt");
  bridge.qrLoginStatus.mockReset().mockResolvedValue({ stage: "finished", outcome: {
    result: { Ok: { Success: { client_id: "historical" } } },
    local_cleanup_pending: false, sync_started: false,
  } });
  bridge.submitQrLoginCode.mockReset();
  bridge.cancelQrLogin.mockReset().mockResolvedValue(undefined);
  bridge.continueQrLogin.mockReset();
  security.getSecurityState.mockReset().mockResolvedValue({
    device_verification: "unknown", cross_signing_identity_exists: false,
    can_verify_with_another_device: false, cross_signing_private_keys: "missing",
    recovery: "disabled", backup: "disabled", remote_backup: "unknown",
    recovery_setup: "unavailable", recovery_key_id: null,
  });
  resetRegisteredActiveWorkspaceState();
  visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  useClientStore.getState().resetTransientAuthState();
  useClientStore.setState({ clientIds: ["existing"], activeClientId: "existing", pendingSecuritySetup: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  if (visibility) Object.defineProperty(document, "visibilityState", visibility);
  else Reflect.deleteProperty(document, "visibilityState");
});

describe("independent continuation lifecycle", () => {
  it.each([true, false])("uses fresh security reads only for a newly signed-in account (%s)", async (newlySignedIn) => {
    bridge.continueQrLogin.mockResolvedValue({ status: "current", client_id: "fresh", newly_signed_in: newlySignedIn });
    await act(async () => { root.render(<>
      <QrLoginFlow rendezvousUrl="https://relay.example.org/" onClose={() => {}} />
      <SecuritySetupHost />
    </>); });
    await act(async () => {
      [...container.querySelectorAll("button")].find((button) => button.textContent === "Show QR code")!.click();
    });
    expect(useClientStore.getState().activeClientId).toBe("fresh");
    if (newlySignedIn) {
      expect(security.getSecurityState).toHaveBeenCalledExactlyOnceWith("fresh");
      expect(document.body.textContent).toContain("Checking this device");
      expect(document.body.textContent).not.toContain("This device is ready for encrypted chats");
    } else {
      expect(security.getSecurityState).not.toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
  });

  it.each(["hidden", "cancelled", "unmounted", "new auth"])("rejects an already dispatched continuation after presentation becomes %s", async (exit) => {
    let resolve!: (value: QrLoginContinuation) => void;
    bridge.continueQrLogin.mockReturnValue(new Promise<QrLoginContinuation>((done) => { resolve = done; }));
    await act(async () => { root.render(<QrLoginFlow rendezvousUrl="https://relay.example.org/" onClose={() => {}} />); });
    await act(async () => {
      [...container.querySelectorAll("button")].find((button) => button.textContent === "Show QR code")!.click();
    });
    expect(bridge.continueQrLogin).toHaveBeenCalledExactlyOnceWith("attempt");
    await act(async () => {
      if (exit === "hidden") {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      } else if (exit === "cancelled") {
        [...container.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click();
      } else if (exit === "unmounted") root.render(null);
      else useClientStore.getState().resetTransientAuthState();
    });
    expect(bridge.cancelQrLogin).toHaveBeenCalledWith("attempt");
    await act(async () => { resolve({ status: "current", client_id: "fresh", newly_signed_in: true }); });
    expect(useClientStore.getState().activeClientId).toBe("existing");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
    expect(useClientStore.getState().clientIds).not.toContain("fresh");
  });
});
