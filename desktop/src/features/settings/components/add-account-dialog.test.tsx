// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeserverInfo } from "@/core/types";

const bridge = vi.hoisted(() => ({
  probeHomeserver: vi.fn(),
  loginPassword: vi.fn(),
  loginSso: vi.fn(),
  restoreSessions: vi.fn(),
  getMyProfile: vi.fn(),
}));

vi.mock("@/core/bridge/auth", () => bridge);
vi.mock("@/core/bridge/profile", () => ({ getMyProfile: bridge.getMyProfile }));

import { useClientStore } from "@/stores/client-store";
import { AddAccountDialog } from "./add-account-dialog";

const homeserver: HomeserverInfo = {
  oauth: null,
  url: "https://matrix.example",
  supports_password_login: true,
  supports_sso: false,
  sliding_sync_available: true,
  sso_oauth_aware_preferred: false,
  sso_flows: [],
};

function button(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
    .filter((element) => element.textContent.trim() === label).at(-1);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

async function click(label: string) {
  await act(async () => { button(label).click(); });
}

async function fill(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement | null;
  if (!input) throw new Error(`Missing input: ${id}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function enterCredentials() {
  await click("Add account");
  await click("Use another server");
  await fill("homeserver", "https://matrix.example");
  await click("Continue");
  await fill("username", "secondary");
  await fill("password", "test-password");
}

describe("Add account dialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.resetAllMocks();
    bridge.probeHomeserver.mockResolvedValue(homeserver);
    bridge.loginPassword.mockResolvedValue({ Success: { client_id: "secondary" } });
    bridge.loginSso.mockResolvedValue({ Success: { client_id: "secondary" } });
    bridge.restoreSessions.mockResolvedValue(["primary", "secondary"]);
    bridge.getMyProfile.mockResolvedValue(null);
    useClientStore.setState({
      isLoggedIn: true,
      clientIds: ["primary"],
      activeClientId: "primary",
      homeserverInfo: null,
      isLoading: false,
      error: null,
      myProfile: null,
      ssoCleanupFailures: [],
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root.render(createElement(AddAccountDialog)); });
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    window.localStorage.clear();
  });

  it("opens the shared form for an existing session without the login-page shell", async () => {
    await click("Add account");

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.querySelector("h2")?.textContent).toBe("Add account");
    expect(dialog?.textContent).toContain("Sign in or create an account with your provider");
    expect(dialog?.textContent).toContain("matrix.org");
    expect(button("Use another server")).toBeDefined();
    expect(dialog?.querySelector("canvas, .h-screen, h1")).toBeNull();
    expect(useClientStore.getState().activeClientId).toBe("primary");
    expect(bridge.loginPassword).not.toHaveBeenCalled();
  });

  it("adds a password account, preserves the original session, and closes on success", async () => {
    await enterCredentials();
    await click("Sign in");

    expect(bridge.loginPassword).toHaveBeenCalledWith(
      "https://matrix.example", "secondary", "test-password",
    );
    expect(useClientStore.getState().clientIds).toEqual(["primary", "secondary"]);
    expect(useClientStore.getState().activeClientId).toBe("secondary");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("offers the same browser SSO flow and closes after successful secondary login", async () => {
    bridge.probeHomeserver.mockResolvedValue({
      ...homeserver,
      supports_sso: true,
      supports_password_login: false,
      sso_flows: [{ id: "provider", name: "Example SSO", icon_url: null }],
    });
    await click("Add account");
    await click("Continue");
    expect(document.getElementById("password")).toBeNull();
    await click("Continue with Example SSO");

    expect(bridge.loginSso).toHaveBeenCalledWith("https://matrix.example", "provider", expect.any(AbortSignal), false);
    expect(useClientStore.getState().clientIds).toEqual(["primary", "secondary"]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("keeps errors in the modal even though another account is already logged in", async () => {
    bridge.loginPassword.mockRejectedValue(new Error("Incorrect password"));
    await enterCredentials();
    await click("Sign in");

    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Incorrect password");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useClientStore.getState().clientIds).toEqual(["primary"]);
    expect(useClientStore.getState().activeClientId).toBe("primary");
  });

  it("selects an already-open inactive account and closes the shared login form", async () => {
    useClientStore.setState({ clientIds: ["primary", "secondary"] });
    bridge.loginPassword.mockResolvedValue({ AlreadyLoggedIn: { client_id: "secondary" } });
    await enterCredentials();
    await click("Sign in");
    expect(useClientStore.getState().activeClientId).toBe("secondary");
    expect(useClientStore.getState().clientIds).toEqual(["primary", "secondary"]);
    expect(bridge.restoreSessions).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("cancels browser SSO on modal close and ignores its late result", async () => {
    bridge.probeHomeserver.mockResolvedValue({ ...homeserver, supports_sso: true });
    let resolve!: (result: unknown) => void;
    bridge.loginSso.mockImplementation(() => new Promise((done) => { resolve = done; }));
    await click("Add account");
    await click("Continue");
    await click("Sign in with browser");
    const signal = bridge.loginSso.mock.calls[0]![2] as AbortSignal;
    await click("Close");
    expect(signal.aborted).toBe(true);
    await act(async () => { resolve({ AlreadyLoggedIn: { client_id: "secondary" } }); });
    expect(useClientStore.getState().activeClientId).toBe("primary");
    expect(useClientStore.getState().clientIds).toEqual(["primary"]);
  });

  it("keeps an actionable unused-session warning in the login form", async () => {
    bridge.probeHomeserver.mockResolvedValue({ ...homeserver, supports_sso: true });
    bridge.loginSso.mockResolvedValue({ SsoCleanupFailed: { user_id: "@alice:example.org", device_id: "UNUSED" } });
    await click("Add account");
    await click("Continue");
    await click("Sign in with browser");
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("@alice:example.org");
    expect(alert?.textContent).toContain("UNUSED");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(useClientStore.getState().activeClientId).toBe("primary");
  });

  it("discards form fields and errors when closed and reopened", async () => {
    bridge.loginPassword.mockRejectedValue(new Error("Incorrect password"));
    await enterCredentials();
    await click("Sign in");
    await click("Close");
    await click("Add account");

    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("matrix.org");
    await click("Continue");
    expect((document.getElementById("username") as HTMLInputElement).value).toBe("");
    expect((document.getElementById("password") as HTMLInputElement).value).toBe("");
    expect(useClientStore.getState().activeClientId).toBe("primary");
  });

  it("retains password recovery from the shared login flow", async () => {
    await click("Add account");
    await click("Continue");
    await click("Forgot password?");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Reset your password");
    expect(useClientStore.getState().activeClientId).toBe("primary");
  });

  it("does not reuse a closed dialog's pending discovery when reopened", async () => {
    let resolve!: (info: HomeserverInfo) => void;
    bridge.probeHomeserver.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await click("Add account");
    await click("Continue");
    await click("Close");
    await click("Add account");
    await act(async () => { resolve(homeserver); });
    expect(document.getElementById("password")).toBeNull();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("matrix.org");
    expect(useClientStore.getState().homeserverInfo).toBeNull();
    expect(useClientStore.getState().activeClientId).toBe("primary");
  });
});
