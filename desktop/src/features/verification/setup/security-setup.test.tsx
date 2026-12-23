// @vitest-environment happy-dom

import { act, createElement, type ComponentProps } from "react";
import type { SasVerificationView } from "../components/sas-verification-view";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecoveryKeyCreationResult, SecurityState, VerificationSession } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import { VerificationHost } from "../components/verification-host";
import { useVerificationStore } from "../state/verification-store";
import { SecuritySetupHost } from "./security-setup-host";
import { CoreCommandError } from "@/core/bridge/common";
import { closeSecuritySetup, openSecuritySetup, useSecuritySetupStore, type SecuritySetupIntent } from "./setup-store";

const bridge = vi.hoisted(() => ({
  getSecurityState: vi.fn(), enableRecovery: vi.fn(), changeRecoveryKey: vi.fn(),
  recoverWithRecoveryKey: vi.fn(), requestSelfVerification: vi.fn(),
  getVerificationSessions: vi.fn(), confirmSasVerification: vi.fn(),
  mismatchSasVerification: vi.fn(), cancelVerification: vi.fn(),
  resetIdentity: vi.fn(), continueResetIdentityWithPassword: vi.fn(),
  continueResetIdentityOauth: vi.fn(), cancelResetIdentity: vi.fn(),
}));
const captured = vi.hoisted(() => ({ sas: null as ComponentProps<typeof SasVerificationView> | null }));
vi.mock("../components/sas-verification-view", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/sas-verification-view")>();
  return { ...actual, SasVerificationView: (props: ComponentProps<typeof SasVerificationView>) => {
    captured.sas = props;
    return createElement(actual.SasVerificationView, props);
  } };
});
const clipboard = vi.hoisted(() => ({ writeClipboardText: vi.fn() }));
const platform = vi.hoisted(() => ({ exportEmergencyKit: vi.fn() }));
vi.mock("@/core/bridge/verification", () => bridge);
vi.mock("@/lib/clipboard", () => clipboard);
vi.mock("@/core/platform/emergency-kit", () => platform);

const fresh: SecurityState = {
  device_verification: "verified", cross_signing_identity_exists: true,
  can_verify_with_another_device: false, cross_signing_private_keys: "complete",
  recovery: "disabled", backup: "enabled", remote_backup: "present",
  recovery_setup: "create_key", recovery_key_id: null,
};
const enabled: SecurityState = {
  ...fresh, recovery: "enabled", recovery_setup: "change_key", recovery_key_id: "public-id-1",
};
const newDevice: SecurityState = {
  ...enabled, device_verification: "unverified", can_verify_with_another_device: true,
  cross_signing_private_keys: "missing", recovery: "incomplete", recovery_setup: "recover",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll("button")).find((candidate) => candidate.textContent === label);
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}

async function click(label: string) {
  await act(async () => { button(label).click(); });
}

async function enter(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  expect(input).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Shared security setup", () => {
  let root: Root;
  let container: HTMLDivElement;
  let clientId: string;
  let state: SecurityState;
  let sessions: VerificationSession[];
  let counter = 0;

  beforeEach(() => {
    vi.resetAllMocks();
    clientId = `@setup-${++counter}:example.test`;
    state = fresh;
    sessions = [];
    invalidateWorkspace();
    useClientStore.setState({ activeClientId: clientId, clientIds: [clientId, "B"], pendingSecuritySetup: null, isLoggedIn: true });
    useSecuritySetupStore.setState({ request: null });
    useVerificationStore.getState().reset();
    bridge.getSecurityState.mockImplementation(async () => state);
    bridge.getVerificationSessions.mockImplementation(async () => sessions);
    bridge.enableRecovery.mockImplementation(async () => {
      state = enabled;
      return { recovery_key: "SYNTHETIC SAVED KEY", recovery_key_id: "public-id-1", user_id: clientId, homeserver_url: "https://delegated.example.test/" };
    });
    bridge.changeRecoveryKey.mockImplementation(async () => {
      state = { ...enabled, recovery_key_id: "public-id-2" };
      return { recovery_key: "SYNTHETIC REPLACEMENT KEY", recovery_key_id: "public-id-2", user_id: clientId, homeserver_url: "https://delegated.example.test/" };
    });
    platform.exportEmergencyKit.mockResolvedValue({ status: "completed" });
    bridge.recoverWithRecoveryKey.mockResolvedValue(undefined);
    bridge.cancelVerification.mockResolvedValue(undefined);
    bridge.confirmSasVerification.mockResolvedValue(undefined);
    bridge.cancelResetIdentity.mockResolvedValue(undefined);
    clipboard.writeClipboardText.mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
  });

  async function render() {
    await act(async () => {
      root.render(<><input aria-label="Draft" defaultValue="Unsent draft" /><SecuritySetupHost /><VerificationHost /></>);
    });
  }

  async function open(intent: SecuritySetupIntent = "overview", automatic = false) {
    await act(async () => { openSecuritySetup(clientId, intent, automatic); });
  }

  async function switchTo(id: string) {
    await act(async () => {
      invalidateWorkspace();
      resetRegisteredActiveWorkspaceState();
      useClientStore.setState({ activeClientId: id, pendingSecuritySetup: null });
    });
  }

  it("offers recovery after a fresh login and lets a ready device continue with its draft intact", async () => {
    useClientStore.setState({ pendingSecuritySetup: clientId });
    await render();
    expect(document.body.textContent).toContain("This device is ready for encrypted chats");
    expect(document.body.textContent).not.toContain("Use another device");
    expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
    await click("Later");
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect((container.querySelector("input") as HTMLInputElement).value).toBe("Unsent draft");
    expect(bridge.enableRecovery).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(`tungstn.security_setup.v1.${clientId}`)).toBe("absent");
    await open("overview", true);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await open();
    expect(button("Save recovery key")).toBeDefined();
  });

  it("restores trusted sessions without a setup ceremony or key rotation", async () => {
    state = enabled;
    await render();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(bridge.getSecurityState).not.toHaveBeenCalled();
    await open("overview", true);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(bridge.enableRecovery).not.toHaveBeenCalled();
    expect(bridge.changeRecoveryKey).not.toHaveBeenCalled();
  });

  it.each(["enabled", "downloading", "resuming"] as const)("finishes an existing recovery setup without deferring it while backup is %s", async (backup) => {
    state = { ...enabled, backup };
    await render();
    await open();
    expect(document.body.textContent).not.toContain("You can save recovery now");
    expect(document.body.textContent).toContain("Recovery is set up");
    expect([...document.querySelectorAll("button")].some((item) => item.textContent === "Later")).toBe(false);
    await click("Done");
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(window.localStorage.getItem(`tungstn.security_setup.v1.${clientId}`)).toBeNull();
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBeNull();
    expect(bridge.changeRecoveryKey).not.toHaveBeenCalled();
  });

  it("waits for SDK readiness without asking a new identity to verify itself", async () => {
    vi.useFakeTimers();
    state = { ...fresh, device_verification: "unknown", cross_signing_identity_exists: false, recovery_setup: "unavailable" };
    await render();
    await open();
    expect(document.body.textContent).toContain("Checking this device");
    expect(document.body.textContent).not.toContain("Use another device");
    state = { ...state, device_verification: "unverified" };
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(document.body.textContent).toContain("Setting up this device");
    expect(bridge.enableRecovery).not.toHaveBeenCalled();
    state = fresh;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(button("Save recovery key")).toBeDefined();
  });

  it("separates history restoration from device readiness", async () => {
    state = { ...fresh, backup: "downloading" };
    await render();
    await open();
    expect(document.body.textContent).toContain("This device is ready for encrypted chats");
    expect(document.body.textContent).toContain("Older encrypted messages are still being restored");
    await click("Later");
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("keeps failed checks visible and retries without inventing a new identity", async () => {
    bridge.getSecurityState.mockRejectedValueOnce(new Error("private server details"));
    await render();
    await open();
    expect(document.querySelector("[role=alert]")?.textContent).toContain("Security options could not be checked");
    expect(document.body.textContent).not.toContain("private server details");
    expect(document.body.textContent).not.toContain("Replace recovery key");
    await click("Retry");
    expect(button("Save recovery key")).toBeDefined();
  });

  it("keeps a post-login failure's dialog available while Retry is pending", async () => {
    bridge.getSecurityState.mockRejectedValueOnce(new Error("offline"));
    await render();
    await open("overview", true);
    const retry = deferred<SecurityState>();
    bridge.getSecurityState.mockReturnValueOnce(retry.promise);
    await click("Retry");
    expect(document.querySelector("[role=dialog]")).not.toBeNull();
    expect(button("Keep browsing").disabled).toBe(false);
    await act(async () => { retry.resolve(fresh); });
    expect(button("Save recovery key")).toBeDefined();
  });

  it.each([undefined, "future_action", "unavailable"])("does not offer recovery mutations for capability %s", async (capability) => {
    state = { ...fresh, recovery_setup: capability } as SecurityState;
    await render();
    await open();
    expect(button("Retry")).toBeDefined();
    expect(document.body.textContent).not.toContain("Create recovery key");
    expect(document.body.textContent).not.toContain("Replace recovery key");
    expect(bridge.enableRecovery).not.toHaveBeenCalled();
  });

  it("offers recovery when listed devices are inaccessible and preserves pasted input after failure", async () => {
    state = newDevice;
    bridge.recoverWithRecoveryKey.mockRejectedValueOnce(new Error("SYNTHETIC INPUT"));
    await render();
    await open();
    await click("I can't access my other devices");
    await click("Use recovery key");
    await enter("setup-recovery-key", "SYNTHETIC INPUT");
    expect((document.getElementById("setup-recovery-key") as HTMLInputElement).type).toBe("password");
    await click("Use recovery key");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("Check your connection and try again");
    expect((document.getElementById("setup-recovery-key") as HTMLInputElement).value).toBe("SYNTHETIC INPUT");
    expect(document.body.textContent).not.toContain("SYNTHETIC INPUT");
    state = enabled;
    await click("Use recovery key");
    expect(document.body.textContent).toContain("This device is ready for encrypted chats");
    expect(document.getElementById("setup-recovery-key")).toBeNull();
    expect(bridge.changeRecoveryKey).not.toHaveBeenCalled();
    expect(bridge.resetIdentity).not.toHaveBeenCalled();
  });

  it("identifies invalid recovery input without treating service failures as invalid keys", async () => {
    state = newDevice;
    bridge.recoverWithRecoveryKey.mockRejectedValueOnce(new CoreCommandError({
      kind: "Other", code: "InvalidRecoveryKey", message: "redacted",
      matrixErrorCode: null, httpStatusCode: null, retryAfterMs: null,
    }));
    await render();
    await open("recover");
    await enter("setup-recovery-key", "SYNTHETIC INPUT");
    await click("Use recovery key");
    expect(document.querySelector("#setup-recovery-key")?.getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("latest saved copy");
    bridge.recoverWithRecoveryKey.mockRejectedValueOnce(new Error("private service failure"));
    await click("Use recovery key");
    expect(document.querySelector("#setup-recovery-key")?.getAttribute("aria-invalid")).toBe("false");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("A service failure does not mean your key is wrong");
    expect(bridge.resetIdentity).not.toHaveBeenCalled();
  });

  async function reviewReset() {
    state = newDevice;
    await render();
    await open();
    await click("I can't access my other devices");
    await click("I don't have my recovery key");
  }

  const passwordAuth = {
    session: "reset-session", flows: [{ stages: ["m.login.password"] }], completed: [],
    supports_password: true, supports_oauth: false, supports_sso: false, auth_error: null,
  };

  it("requires explicit destructive confirmation and permits cancellation before any reset", async () => {
    await reviewReset();
    expect(document.body.textContent).toContain("contacts may see an identity change");
    await click("Back");
    expect(button("Use recovery key")).toBeDefined();
    await click("I don't have my recovery key");
    await click("Continue to reset");
    expect(document.querySelectorAll("[role=alertdialog]")).toHaveLength(1);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(document.body.textContent).toContain("Cancelling authentication cannot undo those changes");
    await click("Cancel");
    expect(bridge.resetIdentity).not.toHaveBeenCalled();
    expect(bridge.cancelResetIdentity).not.toHaveBeenCalled();
    await click("Back");
    await click("Back");
    expect(button("Use another device")).toBeDefined();
  });

  it("rechecks current security state before committing a confirmed reset", async () => {
    await reviewReset();
    await click("Continue to reset");
    state = enabled;
    await click("Reset encrypted identity");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("device options have changed");
    expect(bridge.resetIdentity).not.toHaveBeenCalled();
  });

  it("continues password authentication and checks readiness after the SDK completes", async () => {
    bridge.resetIdentity.mockResolvedValue({ type: "auth_required", auth: passwordAuth });
    bridge.continueResetIdentityWithPassword.mockResolvedValueOnce({ type: "auth_required", auth: {
      ...passwordAuth, auth_error: { kind: "M_FORBIDDEN", message: "private provider text" },
    } }).mockResolvedValueOnce({ type: "complete" });
    await reviewReset();
    await click("Continue to reset");
    await click("Reset encrypted identity");
    expect(document.querySelector("#identity-reset-password")?.getAttribute("autocomplete")).toBe("current-password");
    await enter("identity-reset-password", "synthetic password");
    await click("Approve identity reset");
    expect(document.body.textContent).toContain("Your password was not accepted");
    expect(document.body.textContent).not.toContain("private provider text");
    expect((document.querySelector("#identity-reset-password") as HTMLInputElement).value).toBe("");
    await enter("identity-reset-password", "corrected password");
    await click("Approve identity reset");
    expect(bridge.continueResetIdentityWithPassword).toHaveBeenLastCalledWith(clientId, "corrected password", "reset-session");
    expect(document.body.textContent).toContain("Your encrypted identity has been replaced");
    expect(bridge.enableRecovery).not.toHaveBeenCalled();
    state = fresh;
    await click("Continue to device setup");
    expect(button("Save recovery key")).toBeDefined();
    expect(bridge.cancelResetIdentity).not.toHaveBeenCalled();
  });

  it("cancels an idle authentication prompt with an honest partial-change notice", async () => {
    bridge.resetIdentity.mockResolvedValue({ type: "auth_required", auth: passwordAuth });
    await reviewReset();
    await click("Continue to reset");
    await click("Reset encrypted identity");
    bridge.cancelResetIdentity.mockRejectedValueOnce(new Error("private failure"));
    await click("Cancel");
    expect(document.body.textContent).toContain("Could not stop the pending reset");
    await click("Cancel");
    expect(document.body.textContent).toContain("Cancelling does not restore those changes");
    expect(button("Use recovery key")).toBeDefined();
    expect(bridge.resetIdentity).toHaveBeenCalledTimes(1);
    expect(bridge.continueResetIdentityWithPassword).not.toHaveBeenCalled();
  });

  it.each(["oauth", "unsupported"])("keeps %s authentication explicit and cancellable", async (kind) => {
    bridge.resetIdentity.mockResolvedValue(kind === "oauth"
      ? { type: "oauth_required", approval_url: "https://example.test/approve", session: null }
      : { type: "auth_required", auth: { ...passwordAuth, supports_password: false } });
    bridge.continueResetIdentityOauth.mockResolvedValue({ type: "complete" });
    await reviewReset();
    await click("Continue to reset");
    await click("Reset encrypted identity");
    if (kind === "oauth") {
      expect(document.querySelector("a")?.getAttribute("href")).toBe("https://example.test/approve");
      expect(bridge.continueResetIdentityOauth).not.toHaveBeenCalled();
      await click("I've approved the reset");
      expect(document.body.textContent).toContain("Your encrypted identity has been replaced");
    } else {
      expect(document.body.textContent).toContain("authentication method that Tungstn cannot complete here");
      expect(document.querySelector("#identity-reset-password")).toBeNull();
      await click("Cancel");
      expect(bridge.cancelResetIdentity).toHaveBeenCalledExactlyOnceWith(clientId);
    }
  });

  it("does not silently retry a partially failed reset", async () => {
    bridge.resetIdentity.mockRejectedValue(new Error("private reset failure"));
    await reviewReset();
    await click("Continue to reset");
    await click("Reset encrypted identity");
    expect(document.body.textContent).toContain("Recovery or backup may already have changed");
    expect(document.body.textContent).not.toContain("private reset failure");
    await click("Back");
    expect(bridge.resetIdentity).toHaveBeenCalledTimes(1);
    expect(button("I don't have my recovery key")).toBeDefined();
  });

  it("coalesces reset clicks, blocks closing while pending, and ignores an old generation's response", async () => {
    const pending = deferred<{ type: "oauth_required"; approval_url: string; session: null }>();
    bridge.resetIdentity.mockReturnValue(pending.promise);
    await reviewReset();
    await click("Continue to reset");
    await act(async () => { button("Reset encrypted identity").click(); button("Reset encrypted identity").click(); });
    expect(bridge.resetIdentity).toHaveBeenCalledTimes(1);
    expect(button("Cancel").disabled).toBe(true);
    await switchTo("B");
    await switchTo(clientId);
    await open();
    await act(async () => { pending.resolve({ type: "oauth_required", approval_url: "https://example.test/old", session: null }); });
    expect(document.body.textContent).not.toContain("Open approval page");
    expect(bridge.cancelResetIdentity).not.toHaveBeenCalled();
  });

  it("rechecks device readiness after recovery instead of treating command success as trust", async () => {
    vi.useFakeTimers();
    state = newDevice;
    await render();
    await open("recover");
    await enter("setup-recovery-key", "SYNTHETIC INPUT");
    await click("Use recovery key");
    expect(document.body.textContent).toContain("Confirm this device");
    expect(document.body.textContent).not.toContain("This device is ready for encrypted chats");
    state = enabled;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(document.body.textContent).toContain("This device is ready for encrypted chats");
  });

  it("lets the user revisit the same key and recover from clipboard failure without false acknowledgement", async () => {
    await render();
    await open("save_recovery");
    await click("Create recovery key");
    const displayed = (document.getElementById("new-recovery-key") as HTMLTextAreaElement).value;
    clipboard.writeClipboardText.mockRejectedValueOnce(new Error(displayed));
    await click("Copy");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("Could not copy to clipboard");
    await click("Copy");
    expect(button("Copied")).toBeDefined();
    expect(window.localStorage.getItem(`tungstn.security_setup.v1.${clientId}`)).toBeNull();
    await click("I've saved the key");
    expect(button("Done").disabled).toBe(true);
    await click("Show key");
    expect((document.getElementById("new-recovery-key") as HTMLTextAreaElement).value).toBe(displayed);
    expect(bridge.enableRecovery).toHaveBeenCalledOnce();
    await click("I've saved the key");
    await enter("confirm-new-recovery-key", displayed);
    await click("Done");
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(window.localStorage.getItem(`tungstn.security_setup.v1.${clientId}`)).toBeNull();
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBe("public-id-1");
  });

  it("downloads a complete kit without acknowledging it and preserves the same key after cancellation/failure", async () => {
    await render();
    await open("save_recovery");
    await click("Create recovery key");
    const label = "Download emergency kit";
    const displayed = (document.getElementById("new-recovery-key") as HTMLTextAreaElement).value;
    await click(label);
    const request = platform.exportEmergencyKit.mock.calls[0]![0];
    expect(request.content).toContain(clientId);
    expect(request.content).toContain("https://delegated.example.test/");
    expect(request.content).toContain(displayed);
    expect(request.content).toMatch(/Key created \(UTC\): \d{4}-\d{2}-\d{2}T/);
    expect(request.content).toContain("This kit does not sign you in");
    expect(request.content).toContain("choose Use recovery key");
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBeNull();
    platform.exportEmergencyKit.mockResolvedValueOnce({ status: "cancelled" });
    await click(label);
    expect(document.body.textContent).toContain("Download cancelled");
    platform.exportEmergencyKit.mockResolvedValueOnce({ status: "failed" });
    await click(label);
    expect(document.querySelector("[role=alert]")?.textContent).toContain("could not be saved");
    expect(platform.exportEmergencyKit.mock.calls[2]![0].content).toBe(request.content);
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBeNull();
    await click("I've saved the key");
    await click("Show key");
    expect((document.getElementById("new-recovery-key") as HTMLTextAreaElement).value).toBe(displayed);
    expect(bridge.enableRecovery).toHaveBeenCalledOnce();
    expect(bridge.changeRecoveryKey).not.toHaveBeenCalled();
  });

  it("refuses to acknowledge a newer setup using a previously displayed key", async () => {
    await render();
    await open("save_recovery");
    await click("Create recovery key");
    await click("I've saved the key");
    await enter("confirm-new-recovery-key", "SYNTHETIC SAVED KEY");
    state = { ...enabled, recovery_key_id: "another-device-replaced-it" };
    await click("Done");
    expect(document.querySelector("[role=alert]")?.textContent).toContain("could not be matched");
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBeNull();
    expect(button("Show key").disabled).toBe(false);
  });

  it("keeps a usable same-key exit when acknowledgement storage fails", async () => {
    await render();
    await open("save_recovery");
    await click("Create recovery key");
    await click("I've saved the key");
    await enter("confirm-new-recovery-key", "SYNTHETIC SAVED KEY");
    const write = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
    await click("Done");
    expect(document.body.textContent).toContain("could not remember your save confirmation");
    write.mockRestore();
    await click("Show key");
    await click("Close without saving…");
    await click("Close without saving");
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBeNull();
  });

  it("aborts native exports across account changes and ignores late completion", async () => {
    const old = deferred<{ status: string }>();
    platform.exportEmergencyKit.mockReturnValueOnce(old.promise);
    await render();
    await open("save_recovery");
    await click("Create recovery key");
    await click("Download emergency kit");
    const signal = platform.exportEmergencyKit.mock.calls[0]![1] as AbortSignal;
    await switchTo("B");
    expect(signal.aborted).toBe(true);
    await switchTo(clientId);
    await open();
    await act(async () => { old.resolve({ status: "completed" }); });
    expect(document.body.textContent).not.toContain("Emergency kit downloaded");
    expect(document.getElementById("new-recovery-key")).toBeNull();
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBeNull();
  });

  it("keeps Copy usable for an old creation response without inventing export metadata or saved state", async () => {
    bridge.enableRecovery.mockImplementationOnce(async () => { state = enabled; return { recovery_key: "SYNTHETIC SAVED KEY" }; });
    await render();
    await open("save_recovery");
    await click("Create recovery key");
    expect(button("Download emergency kit").disabled).toBe(true);
    await click("Copy");
    await click("I've saved the key");
    await enter("confirm-new-recovery-key", "SYNTHETIC SAVED KEY");
    await click("Done");
    expect(document.body.textContent).toContain("could not be matched");
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBeNull();
  });

  it("explains committed recovery before closing and never silently replaces an interrupted key", async () => {
    await render();
    const opener = container.querySelector("input")!;
    opener.focus();
    await open("save_recovery");
    await click("Create recovery key");
    await click("Close without saving…");
    expect(document.querySelectorAll("[role=dialog]")).toHaveLength(0);
    expect(document.querySelectorAll("[role=alertdialog]")).toHaveLength(1);
    expect(document.body.textContent).toContain("Recovery is already set up");
    await click("Show key");
    expect(document.getElementById("new-recovery-key")).not.toBeNull();
    await click("Close without saving…");
    await click("Close without saving");
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    await open("save_recovery");
    expect(document.body.textContent).toContain("cannot display a previously created key");
    expect(document.getElementById("new-recovery-key")).toBeNull();
    expect(bridge.enableRecovery).toHaveBeenCalledOnce();
    expect(bridge.changeRecoveryKey).not.toHaveBeenCalled();
  });

  it("requires explicit destructive confirmation before replacing a key", async () => {
    state = enabled;
    window.localStorage.setItem(`tungstn.recovery_saved.v1.${clientId}`, "public-id-1");
    await render();
    await open("replace_key");
    expect(document.querySelector("[role=alertdialog]")?.textContent).toContain("The old key will stop working");
    await click("Cancel");
    expect(bridge.changeRecoveryKey).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBe("public-id-1");
    await click("Replace recovery key");
    await click("Replace recovery key");
    expect(bridge.changeRecoveryKey).toHaveBeenCalledOnce();
    expect(document.getElementById("new-recovery-key")).not.toBeNull();
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBeNull();
  });

  it("ignores late checks and keys across A to B to A account changes", async () => {
    const oldState = deferred<SecurityState>();
    bridge.getSecurityState.mockReturnValueOnce(oldState.promise);
    await render();
    await open();
    await switchTo("B");
    await switchTo(clientId);
    await open("save_recovery");
    await act(async () => { oldState.resolve(enabled); });
    const oldKey = deferred<RecoveryKeyCreationResult>();
    bridge.enableRecovery.mockReturnValueOnce(oldKey.promise);
    await click("Create recovery key");
    await switchTo("B");
    await switchTo(clientId);
    await open("save_recovery");
    await act(async () => { oldKey.resolve({ recovery_key: "STALE SYNTHETIC KEY" }); });
    expect(document.getElementById("new-recovery-key")).toBeNull();
    expect(button("Create recovery key")).toBeDefined();
    expect(bridge.enableRecovery).toHaveBeenCalledExactlyOnceWith(clientId);
  });

  it("clears secret input and rejects late recovery results on same-account session replacement", async () => {
    state = newDevice;
    const old = deferred<void>();
    bridge.recoverWithRecoveryKey.mockReturnValueOnce(old.promise);
    await render();
    await open("recover");
    await enter("setup-recovery-key", "OLD INPUT");
    await click("Use recovery key");
    await switchTo(clientId);
    await open("recover");
    await enter("setup-recovery-key", "NEW INPUT");
    await act(async () => { old.resolve(); });
    expect((document.getElementById("setup-recovery-key") as HTMLInputElement).value).toBe("NEW INPUT");
  });

  it("coalesces entry points and clears the consumed login request across host remount", async () => {
    useClientStore.setState({ pendingSecuritySetup: clientId });
    await render();
    await open();
    await open("save_recovery");
    expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
    await click("Later");
    await act(async () => { root.render(null); });
    await render();
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("discards a generated key when close and reopen are batched in the same workspace", async () => {
    await render();
    await open("save_recovery");
    await click("Create recovery key");
    const previous = useSecuritySetupStore.getState().request!;
    await act(async () => {
      closeSecuritySetup(previous);
      openSecuritySetup(clientId);
    });
    expect(document.getElementById("new-recovery-key")).toBeNull();
    expect(document.body.textContent).toContain("cannot display a previously created key");
    expect(bridge.enableRecovery).toHaveBeenCalledOnce();
  });

  it("does not reuse deferral metadata for another account or another recovery setup", async () => {
    state = { ...enabled, recovery: "incomplete", recovery_setup: "recover" };
    await render();
    await open();
    await click("Later");
    await open("overview", true);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    state = { ...state, recovery_key_id: "public-id-2" };
    await open("overview", true);
    expect(document.querySelector("[role=dialog]")).not.toBeNull();
    await click("Later");
    await switchTo("B");
    await act(async () => { openSecuritySetup("B", "overview", true); });
    expect(document.querySelector("[role=dialog]")).not.toBeNull();
  });

  it("keeps one verification surface and waits for the SDK to complete confirmation", async () => {
    state = newDevice;
    const flow = { other_user_id: clientId, flow_id: "flow" };
    sessions = [{ client_id: clientId, flow, direction: "outgoing", other_device_id: "OTHER",
      is_self_verification: true, room_id: null, event_id: null, sequence: 1,
      state: { phase: "comparing_emojis", emojis: [{ symbol: "🐶", description: "Dog" }], confirmed_by_us: false, available_actions: ["confirm", "mismatch", "cancel"] } }];
    bridge.requestSelfVerification.mockResolvedValue(flow);
    await render();
    await open();
    await click("Use another device");
    expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
    await act(async () => { await useVerificationStore.getState().confirm(clientId, flow); });
    expect(document.body.textContent).not.toContain("This device is ready for encrypted chats");
    state = enabled;
    await act(async () => { useVerificationStore.getState().applySession({ ...sessions[0]!, state: { phase: "done" } }); });
    expect(document.body.textContent).toContain("This device is ready for encrypted chats");
    await click("Done");
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("retries a committed verification flow after hydration fails without requesting another flow", async () => {
    state = newDevice;
    const flow = { other_user_id: clientId, flow_id: "accepted-flow" };
    bridge.requestSelfVerification.mockResolvedValue(flow);
    await render();
    await open();
    bridge.getVerificationSessions.mockRejectedValueOnce(new Error("offline"));
    await click("Use another device");
    expect(document.body.textContent).toContain("Device confirmation could not be loaded");
    expect(button("Back")).toBeDefined();
    await click("Retry");
    expect(document.body.textContent).toContain("Device confirmation could not be loaded");
    sessions = [{ client_id: clientId, flow, direction: "outgoing", other_device_id: "OTHER",
      is_self_verification: true, room_id: null, event_id: null, sequence: 1,
      state: { phase: "comparing_emojis", emojis: [{ symbol: "🐶", description: "Dog" }], confirmed_by_us: false, available_actions: ["confirm", "mismatch", "cancel"] } }];
    await click("Retry");
    expect(document.body.textContent).not.toContain("Device confirmation could not be loaded");
    expect(document.body.textContent).toContain("Dog");
    expect(bridge.requestSelfVerification).toHaveBeenCalledExactlyOnceWith(clientId);
    await click("Back");
    expect(bridge.cancelVerification).toHaveBeenCalledExactlyOnceWith(clientId, flow);
    expect(button("Use recovery key")).toBeDefined();
  });

  it.each(["A-B-A", "replace", "unmount", "reopen"] as const)("rejects a retained confirmation after %s", async (transition) => {
    state = newDevice;
    const flow = { other_user_id: clientId, flow_id: "retired-flow" };
    sessions = [{ client_id: clientId, flow, direction: "outgoing", other_device_id: "OTHER",
      is_self_verification: true, room_id: null, event_id: null, sequence: 1,
      state: { phase: "comparing_emojis", emojis: [{ symbol: "🐶", description: "Dog" }], confirmed_by_us: false, available_actions: ["confirm", "mismatch", "cancel"] } }];
    bridge.requestSelfVerification.mockResolvedValue(flow);
    await render();
    await open();
    await click("Use another device");
    expect(document.body.textContent).toContain("Dog");
    const oldConfirm = captured.sas!.onConfirm!;
    if (transition === "A-B-A") { await switchTo("B"); await switchTo(clientId); }
    else if (transition === "replace") await switchTo(clientId);
    else if (transition === "unmount") await act(async () => { root.render(null); });
    else await act(async () => {
      closeSecuritySetup(useSecuritySetupStore.getState().request!);
      openSecuritySetup(clientId);
    });
    await act(async () => { oldConfirm(); });
    expect(bridge.confirmSasVerification).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps Back reachable during %s retried restoration without showing a premature error", async (retry) => {
    state = newDevice;
    const flow = { other_user_id: clientId, flow_id: "loading-flow" };
    const pending = deferred<VerificationSession[]>();
    bridge.requestSelfVerification.mockResolvedValue(flow);
    await render();
    await open();
    if (retry) bridge.getVerificationSessions.mockRejectedValueOnce(new Error("offline"));
    bridge.getVerificationSessions.mockReturnValueOnce(pending.promise);
    await click("Use another device");
    if (retry) {
      expect(document.body.textContent).toContain("Device confirmation could not be loaded");
      await click("Retry");
    }
    expect(document.body.textContent).toContain("Restoring device confirmation");
    expect(document.body.textContent).not.toContain("Device confirmation could not be loaded");
    expect(button("Back").disabled).toBe(false);
    await click("Back");
    expect(bridge.cancelVerification).toHaveBeenCalledExactlyOnceWith(clientId, flow);
    await act(async () => { pending.resolve([]); });
    expect(button("Use another device")).toBeDefined();
    expect(document.body.textContent).not.toContain("Device confirmation could not be loaded");
    expect(bridge.requestSelfVerification).toHaveBeenCalledTimes(1);
  });

  it("returns keyboard focus to the opener on Escape and keeps security details in the task", async () => {
    state = newDevice;
    await render();
    const opener = container.querySelector("input")!;
    opener.focus();
    await open();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
    await open();
    await click("I can't access my other devices");
    await click("Back");
    const request = useSecuritySetupStore.getState().request;
    const checks = bridge.getSecurityState.mock.calls.length;
    await click("Security details");
    expect(useSecuritySetupStore.getState().request).toBe(request);
    expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
    expect(document.activeElement?.textContent).toBe("Security details");
    expect(document.querySelector("dl")?.textContent).toMatch(/Message backup/i);
    expect(bridge.getSecurityState).toHaveBeenCalledTimes(checks);
    await click("Back");
    expect(document.activeElement).toBe(button("Security details"));
    expect(document.body.textContent).toContain("Use another device");
    expect(useSecuritySetupStore.getState().request).toBe(request);
    expect(bridge.enableRecovery).not.toHaveBeenCalled();
    expect(bridge.changeRecoveryKey).not.toHaveBeenCalled();
    expect(bridge.recoverWithRecoveryKey).not.toHaveBeenCalled();
    expect(bridge.resetIdentity).not.toHaveBeenCalled();
  });

  it.each([false, true])("inspecting details preserves progress and the %s automatic request", async (automatic) => {
    window.localStorage.setItem(`tungstn.security_setup.v1.${clientId}`, "old-setup");
    await render();
    await open("overview", automatic);
    const request = useSecuritySetupStore.getState().request;
    const close = vi.fn();
    request!.onClose = close;
    const progress = window.localStorage.getItem(`tungstn.security_setup.v1.${clientId}`);
    const saved = window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`);
    await click("Security details");
    await click("Back");
    expect(useSecuritySetupStore.getState().request).toBe(request);
    expect(close).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(`tungstn.security_setup.v1.${clientId}`)).toBe(progress);
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBe(saved);
    expect(bridge.enableRecovery).not.toHaveBeenCalled();
    expect(bridge.changeRecoveryKey).not.toHaveBeenCalled();
  });

  it("keeps saved acknowledgement intact while inspecting an existing recovery setup", async () => {
    state = enabled;
    window.localStorage.setItem(`tungstn.recovery_saved.v1.${clientId}`, "public-id-1");
    await render();
    await open();
    await click("Security details");
    await click("Back");
    expect(window.localStorage.getItem(`tungstn.recovery_saved.v1.${clientId}`)).toBe("public-id-1");
    expect(window.localStorage.getItem(`tungstn.security_setup.v1.${clientId}`)).toBeNull();
  });

  it("retires open details when the account generation is replaced", async () => {
    await render();
    await open();
    await click("Security details");
    await switchTo(clientId);
    expect(document.querySelector("[role=dialog]")).toBeNull();
    await open();
    expect(document.body.textContent).toContain("Save recovery key");
    expect(document.querySelector("dl")).toBeNull();
  });
});
