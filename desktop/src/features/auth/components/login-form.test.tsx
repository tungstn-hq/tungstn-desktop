// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeserverInfo } from "@/core/types";

const mocks = vi.hoisted(() => ({
  probe: vi.fn(), probeRegistration: vi.fn(), register: vi.fn(),
  password: vi.fn(), sso: vi.fn(), oauth: vi.fn(), open: vi.fn(),
}));
vi.mock("@/core/bridge/auth", () => ({
  probeHomeserver: (input: string) => mocks.probe(input),
  probeTokenRegistration: (url: string) => mocks.probeRegistration(url),
  registerWithToken: (...args: unknown[]) => mocks.register(...args),
  loginPassword: (...args: unknown[]) => mocks.password(...args),
  loginSso: (...args: unknown[]) => mocks.sso(...args),
  loginOAuth: (...args: unknown[]) => mocks.oauth(...args),
}));
vi.mock("@/core/platform/external", () => ({ openExternalUrl: (url: string) => mocks.open(url) }));

import { useClientStore } from "@/stores/client-store";
import { LoginForm } from "./login-form";

const info: HomeserverInfo = {
  oauth: null,
  url: "https://api.example.org/", server_name: "example.org", login_hint: "@alice:example.org",
  supports_password_login: true, supports_sso: true, sso_oauth_aware_preferred: false,
  sso_flows: [{ id: "company", name: "Company", icon_url: null }], sliding_sync_available: false,
};
let container: HTMLDivElement;
let root: Root;
let mounted: boolean;
const success = vi.fn();

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.probe.mockReset().mockResolvedValue(info);
  mocks.probeRegistration.mockReset().mockResolvedValue(false);
  mocks.register.mockReset();
  mocks.password.mockReset().mockResolvedValue("Cancelled");
  mocks.sso.mockReset().mockResolvedValue("Cancelled");
  mocks.oauth.mockReset().mockResolvedValue("Cancelled");
  useClientStore.getState().resetTransientAuthState();
  useClientStore.setState({ homeserverInfo: null, error: null, isLoading: false, ssoCleanupFailures: [], clientIds: [], activeClientId: null, pendingSecuritySetup: null });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  mounted = true;
  await act(async () => { root.render(<LoginForm onSuccess={success} renderHeader={(subtitle) => <h1>{subtitle}</h1>} />); });
});

afterEach(async () => {
  if (mounted) await act(async () => { root.unmount(); });
  container.remove();
});

function button(label: string) {
  const result = [...container.querySelectorAll("button")].find((node) => node.textContent === label);
  expect(result, `button ${label}`).toBeDefined();
  return result!;
}
function passwordSubmit() {
  return [...container.querySelectorAll("button")].find((node) =>
    !node.hasAttribute("aria-pressed") && ["Sign in", "Signing in…"].includes(node.textContent ?? ""))!;
}
async function click(label: string) { await act(async () => { button(label).click(); }); }
async function fill(id: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
  expect(input, id).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit() {
  await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}
async function choose(input: string) {
  await click("Use another server");
  await fill("homeserver", input);
  await submit();
}

describe("account provider entry", () => {
  it("offers both tasks and identifies the default provider before probing", () => {
    expect(button("Sign in").getAttribute("aria-pressed")).toBe("true");
    expect(button("Create account")).toBeDefined();
    expect(button("Use another server")).toBeDefined();
    expect(container.textContent).toContain("Account provider");
    expect(container.textContent).toContain("matrix.org");
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("uses the resolved provider for password and browser sign-in", async () => {
    await choose("@alice:example.org");
    expect(mocks.probe).toHaveBeenCalledWith("@alice:example.org");
    expect(container.textContent).toContain("example.org");
    expect(container.textContent).toContain(info.url);
    expect(container.querySelector<HTMLInputElement>("#username")?.value).toBe("@alice:example.org");
    await fill("password", "synthetic-password");
    const submitPassword = [...container.querySelectorAll("button")].find((node) => node.textContent === "Sign in" && !node.hasAttribute("aria-pressed"))!;
    await act(async () => { submitPassword.click(); });
    expect(mocks.password).toHaveBeenCalledWith(info.url, "@alice:example.org", "synthetic-password");
    await click("Continue with Company");
    expect(mocks.sso.mock.calls[0]?.slice(0, 2)).toEqual([info.url, "company"]);
    expect(success).not.toHaveBeenCalled();
  });

  it("preserves account creation through discovery, browser handoff, and Back", async () => {
    mocks.probe.mockResolvedValueOnce({ ...info, sso_oauth_aware_preferred: true });
    await click("Create account");
    await choose("example.org");
    expect(container.textContent).toContain("Create account in browser");
    const create = [...container.querySelectorAll("button")].find((node) => node.textContent === "Create account" && !node.hasAttribute("aria-pressed"))!;
    await act(async () => { create.click(); });
    expect(mocks.sso).toHaveBeenCalledWith(info.url, null, expect.any(AbortSignal), true);
    expect(mocks.open).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Create account in browser");
    await click("Back");
    expect(button("Create account").getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector<HTMLInputElement>("#homeserver")?.value).toBe("example.org");
  });

  it("enters shared security setup for the account returned by browser registration", async () => {
    mocks.probe.mockResolvedValueOnce({ ...info, sso_oauth_aware_preferred: true });
    mocks.sso.mockResolvedValueOnce({ Success: { client_id: "created@example.org" } });
    await click("Create account");
    await choose("example.org");
    await act(async () => { container.querySelector<HTMLButtonElement>("button:not([aria-pressed]) svg.lucide-user-plus")?.closest("button")?.click(); });
    expect(mocks.sso).toHaveBeenCalledWith(info.url, null, expect.any(AbortSignal), true);
    expect(success).toHaveBeenCalledOnce();
    expect(useClientStore.getState().activeClientId).toBe("created@example.org");
    expect(useClientStore.getState().pendingSecuritySetup).toBe("created@example.org");
  });

  it.each(["Cancel", "Back", "Sign in", "unmount", "account switch"])("ignores a late registration result after %s", async (exit) => {
    mocks.probe.mockResolvedValueOnce({ ...info, sso_oauth_aware_preferred: true });
    let finish!: (result: unknown) => void;
    mocks.sso.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await click("Create account");
    await choose("example.org");
    const create = [...container.querySelectorAll("button")].find((node) => node.textContent === "Create account" && !node.hasAttribute("aria-pressed"))!;
    await act(async () => { create.click(); create.click(); });
    expect(mocks.sso).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Waiting for this provider");
    const signal = mocks.sso.mock.calls[0]![2] as AbortSignal;
    if (exit === "unmount") {
      await act(async () => { root.unmount(); });
      mounted = false;
    } else if (exit === "account switch") {
      useClientStore.setState({ clientIds: ["existing"], activeClientId: null });
      await act(async () => { await useClientStore.getState().switchAccount("existing"); });
    } else {
      await click(exit);
    }
    if (exit === "Cancel") expect(document.activeElement).toBe(create);
    expect(signal.aborted).toBe(true);
    await act(async () => { finish({ Success: { client_id: "late@example.org" } }); });
    expect(success).not.toHaveBeenCalled();
    expect(useClientStore.getState().activeClientId).not.toBe("late@example.org");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
  });

  it("explains the manual signup fallback without starting unsupported registration", async () => {
    await click("Create account");
    await choose("example.org");
    expect(container.textContent).toContain("then return here and choose Sign in");
    await click("Open homeserver");
    expect(mocks.open).toHaveBeenCalledWith("https://api.example.org");
    expect(mocks.sso).not.toHaveBeenCalled();
    await click("Sign in");
    expect(container.querySelector<HTMLInputElement>("#username")?.value).toBe(info.login_hint);
  });

  it("does not promise a usable return path for an unsupported authentication method", async () => {
    mocks.probe.mockResolvedValueOnce({ ...info, supports_sso: false, supports_password_login: false });
    await click("Create account");
    await choose("example.org");
    expect(container.textContent).toContain("does not offer a sign-in method supported by Tungstn yet");
    expect(container.textContent).not.toContain("then return here and choose Sign in");
    expect(mocks.sso).not.toHaveBeenCalled();
  });

  it("keeps provider context and allows retry after a browser registration failure", async () => {
    mocks.probe.mockResolvedValueOnce({ ...info, sso_oauth_aware_preferred: true });
    mocks.sso.mockRejectedValueOnce(new Error("Browser sign-in timed out. Try again."));
    await click("Create account");
    await choose("example.org");
    const create = () => [...container.querySelectorAll("button")].find((node) => node.textContent === "Create account" && !node.hasAttribute("aria-pressed"))!;
    await act(async () => { create().click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("timed out");
    expect(container.textContent).toContain(info.url);
    expect(create().disabled).toBe(false);
    mocks.sso.mockResolvedValueOnce({ AlreadyLoggedIn: { client_id: "existing@example.org" } });
    await act(async () => { create().click(); });
    expect(success).toHaveBeenCalledOnce();
    expect(useClientStore.getState().activeClientId).toBe("existing@example.org");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
  });

  it("keeps edited non-secret context on Back but clears the password", async () => {
    await choose("@alice:example.org");
    await fill("username", "@second:example.org");
    await fill("password", "synthetic-password");
    await click("Back");
    expect(container.querySelector<HTMLInputElement>("#homeserver")?.value).toBe("@alice:example.org");
    await submit();
    expect(container.querySelector<HTMLInputElement>("#username")?.value).toBe("@second:example.org");
    expect(container.querySelector<HTMLInputElement>("#password")?.value).toBe("");
  });

  it("keeps invalid input and provides an associated persistent error and Retry", async () => {
    mocks.probe.mockRejectedValueOnce(new Error("Enter a valid Matrix ID or server"));
    await choose("alice@example.org");
    expect(container.querySelector<HTMLInputElement>("#homeserver")?.value).toBe("alice@example.org");
    expect(container.querySelector("#homeserver")?.getAttribute("aria-describedby")).toContain("homeserver-error");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Check the address");
    expect(button("Retry")).toBeDefined();
    await fill("homeserver", "https://api.example.org/");
    await submit();
    expect(mocks.probe).toHaveBeenLastCalledWith("https://api.example.org/");
    expect(container.querySelector("#password")).not.toBeNull();
  });

  it("does not advance or restore old capabilities after editing a pending probe", async () => {
    let resolve!: (value: HomeserverInfo) => void;
    mocks.probe.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await choose("old.example.org");
    await submit();
    expect(mocks.probe).toHaveBeenCalledTimes(1);
    await fill("homeserver", "new.example.org");
    await act(async () => { resolve(info); });
    expect(container.querySelector<HTMLInputElement>("#homeserver")?.value).toBe("new.example.org");
    expect(container.querySelector("#password")).toBeNull();
    expect(useClientStore.getState().homeserverInfo).toBeNull();
  });

  it("cancels pending discovery on mode change and unmount", async () => {
    let resolve!: (value: HomeserverInfo) => void;
    mocks.probe.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await choose("example.org");
    await click("Create account");
    await act(async () => { resolve(info); });
    expect(container.querySelector("#homeserver")).not.toBeNull();
    mocks.probe.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    await submit();
    await act(async () => { root.unmount(); });
    mounted = false;
    await act(async () => { resolve(info); });
    expect(useClientStore.getState().homeserverInfo).toBeNull();
  });

  it("explains unsupported login methods and retains the server override", async () => {
    mocks.probe.mockResolvedValueOnce({ ...info, supports_sso: false, supports_password_login: false });
    await choose("example.org");
    expect(container.textContent).toContain("does not offer a sign-in method supported by Tungstn");
    expect(button("Use another server")).toBeDefined();
    expect(container.querySelector("#password")).toBeNull();
  });

  it("lets a new provider finish after an older probe fails while it is pending", async () => {
    let rejectOld!: (error: Error) => void;
    let resolveNew!: (value: HomeserverInfo) => void;
    mocks.probe.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    await choose("old.example.org");
    await fill("homeserver", "new.example.org");
    mocks.probe.mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    await submit();
    await act(async () => { rejectOld(new Error("Old provider is offline")); });
    expect(useClientStore.getState().isLoading).toBe(true);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector("#password")).toBeNull();
    const current = { ...info, url: "https://new-api.example.org/", server_name: "new.example.org", login_hint: null };
    await act(async () => { resolveNew(current); });
    expect(container.querySelector("#password")).not.toBeNull();
    expect(container.textContent).toContain(current.url);
    expect(useClientStore.getState().homeserverInfo).toEqual(current);
  });

  it("discards pending default-provider discovery when choosing a custom server", async () => {
    let resolveDefault!: (value: HomeserverInfo) => void;
    mocks.probe.mockImplementationOnce(() => new Promise((resolve) => { resolveDefault = resolve; }));
    await submit();
    expect(mocks.probe).toHaveBeenCalledWith("matrix.org");
    await click("Use another server");
    await fill("homeserver", "example.org");
    await act(async () => { resolveDefault({ ...info, url: "https://matrix.org/", server_name: "matrix.org" }); });
    expect(container.querySelector<HTMLInputElement>("#homeserver")?.value).toBe("example.org");
    expect(container.querySelector("#password")).toBeNull();
    expect(useClientStore.getState().homeserverInfo).toBeNull();
    await submit();
    expect(container.textContent).toContain(info.url);
    expect(container.querySelector("#password")).not.toBeNull();
  });

  it("does not navigate when an account switch cancels discovery", async () => {
    let resolveProbe!: (value: HomeserverInfo) => void;
    mocks.probe.mockImplementationOnce(() => new Promise((resolve) => { resolveProbe = resolve; }));
    useClientStore.setState({ clientIds: ["a", "b"], activeClientId: "a" });
    await choose("example.org");
    await act(async () => { await useClientStore.getState().switchAccount("b"); });
    await act(async () => { resolveProbe(info); });
    expect(container.querySelector("#homeserver")).not.toBeNull();
    expect(container.querySelector("#password")).toBeNull();
    expect(useClientStore.getState().homeserverInfo).toBeNull();
    expect(success).not.toHaveBeenCalled();
  });
});


describe("registration tokens", () => {
  const strongPassword = "correct horse battery staple 1949";

  async function fillRegistration() {
    await fill("registration-username", "newuser");
    await fill("registration-password", strongPassword);
    await fill("registration-confirm-password", strongPassword);
    await fill("registration-token", "test-token");
    await act(async () => { await vi.dynamicImportSettled(); });
  }

  it("requires matching strong passwords before sending credentials", async () => {
    mocks.probeRegistration.mockResolvedValue(true);
    await click("Create account");
    await choose("example.org");
    await fill("registration-username", "newuser");
    await fill("registration-token", "test-token");
    await fill("registration-password", "password");
    await fill("registration-confirm-password", "password");
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.querySelector("#registration-password-strength")?.textContent).toContain("Strong required");
    expect(button("Create account with token").disabled).toBe(true);
    await submit();
    await fill("registration-password", strongPassword);
    await fill("registration-confirm-password", strongPassword + " ");
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(container.querySelector("#registration-confirm-password")?.getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("passwords do not match");
    await submit();
    expect(mocks.register).not.toHaveBeenCalled();
    await fill("registration-confirm-password", strongPassword);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(button("Create account with token").disabled).toBe(false);
  });

  it("uses delegated signup without probing legacy registration when the provider prefers OAuth-aware SSO", async () => {
    mocks.probe.mockResolvedValue({ ...info, sso_oauth_aware_preferred: true });
    await click("Create account");
    await choose("example.org");
    expect(mocks.probeRegistration).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Create account in browser");
    expect(container.querySelector("#registration-token")).toBeNull();
  });

  it("discovers signup on demand and uses the registered Matrix ID for sign-in and security setup", async () => {
    mocks.probeRegistration.mockResolvedValue(true);
    mocks.register.mockResolvedValue({ status: "created", user_id: "@newuser:example.org" });
    mocks.password.mockResolvedValue({ Success: { client_id: "newuser@example.org" } });
    await choose("example.org");
    expect(mocks.probeRegistration).not.toHaveBeenCalled();
    await click("Create account");
    expect(mocks.probeRegistration).toHaveBeenCalledWith(info.url);
    expect(button("Create account with token").disabled).toBe(true);
    await fillRegistration();
    await submit();
    expect(mocks.register).toHaveBeenCalledWith(info.url, "newuser", strongPassword, "test-token", null);
    expect(mocks.password).toHaveBeenCalledWith(info.url, "@newuser:example.org", strongPassword);
    expect(useClientStore.getState().pendingSecuritySetup).toBe("newuser@example.org");
    expect(success).toHaveBeenCalledOnce();
  });

  it("reuses the UIA session for a corrected token, and confirms creation even if sign-in fails", async () => {
    mocks.probeRegistration.mockResolvedValue(true);
    mocks.register.mockResolvedValueOnce({ status: "failed", reason: "token_rejected", session: "signup" })
      .mockResolvedValueOnce({ status: "created", user_id: "@newuser:example.org" });
    mocks.password.mockRejectedValueOnce(new Error("Sign-in unavailable"));
    await click("Create account");
    await choose("example.org");
    await fillRegistration();
    await submit();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("rejected this registration token");
    await fill("registration-token", "corrected-token");
    await submit();
    expect(mocks.register).toHaveBeenLastCalledWith(info.url, "newuser", strongPassword, "corrected-token", "signup");
    expect(container.textContent).toContain("Account created as @newuser:example.org");
    expect(container.querySelector<HTMLInputElement>("#username")?.value).toBe("@newuser:example.org");
    expect(container.querySelector("#registration-token")).toBeNull();
    expect(container.textContent).toContain("Sign-in unavailable");
  });

  it("offers both signup methods when advertised and drops late registration after switching modes", async () => {
    mocks.probe.mockResolvedValue({ ...info, oauth: { supports_signup: true } });
    mocks.probeRegistration.mockResolvedValue(true);
    let finish!: (value: unknown) => void;
    mocks.register.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await click("Create account");
    await choose("example.org");
    expect(container.textContent).toContain("Create account in browser");
    await fillRegistration();
    await submit();
    await submit();
    expect(mocks.register).toHaveBeenCalledOnce();
    await click("Sign in");
    await act(async () => { finish({ status: "created", user_id: "@old:example.org" }); });
    expect(mocks.password).not.toHaveBeenCalled();
    await click("Create account");
    expect(container.querySelector<HTMLInputElement>("#registration-token")?.value).toBe("");
  });

  it("allows discovery to be retried after a network error", async () => {
    mocks.probeRegistration.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(true);
    await click("Create account");
    await choose("example.org");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not check");
    await click("Retry");
    expect(container.querySelector("#registration-token")).not.toBeNull();
  });
});

describe("native browser sign-in", () => {
  it("signs into an OAuth-only provider and selects the returned account for shared security setup", async () => {
    mocks.probe.mockResolvedValueOnce({ ...info, supports_sso: false, supports_password_login: false, oauth: { supports_signup: true } });
    mocks.oauth.mockResolvedValueOnce({ Success: { client_id: "oauth@example.org" } });
    await choose("example.org");
    expect(container.textContent).not.toContain("does not offer a sign-in method");
    await click("Sign in with browser");
    expect(mocks.oauth).toHaveBeenCalledWith(info.url, expect.any(AbortSignal), false);
    expect(success).toHaveBeenCalledOnce();
    expect(useClientStore.getState().activeClientId).toBe("oauth@example.org");
    expect(useClientStore.getState().pendingSecuritySetup).toBe("oauth@example.org");
  });

  it.each([true, false])("gates native signup by prompt=create capability (%s)", async (supports_signup) => {
    mocks.probe.mockResolvedValueOnce({ ...info, supports_sso: false, supports_password_login: false, oauth: { supports_signup } });
    await click("Create account");
    await choose("example.org");
    const create = [...container.querySelectorAll("button")].find((node) => node.textContent === "Create account" && !node.hasAttribute("aria-pressed"));
    if (supports_signup) {
      await act(async () => { create!.click(); });
      expect(mocks.oauth).toHaveBeenCalledWith(info.url, expect.any(AbortSignal), true);
    } else {
      expect(create).toBeUndefined();
      expect(container.textContent).toContain("then return here and choose Sign in");
      expect(mocks.oauth).not.toHaveBeenCalled();
    }
    expect(mocks.sso).not.toHaveBeenCalled();
  });

});

describe("sign-in method choices", () => {
  it.each([
    { name: "OAuth only", oauth: { supports_signup: false }, sso: false, password: false },
    { name: "SSO only", oauth: null, sso: true, password: false },
    { name: "password only", oauth: null, sso: false, password: true },
    { name: "mixed", oauth: { supports_signup: false }, sso: true, password: true },
  ])("offers the advertised methods for $name", async ({ oauth, sso, password }) => {
    mocks.probe.mockResolvedValueOnce({ ...info, oauth, supports_sso: sso, supports_password_login: password, sso_flows: [] });
    await choose("example.org");
    expect(container.querySelector("#password") !== null).toBe(password);
    const browserActions = [...container.querySelectorAll("button")].filter((node) => node.textContent === "Sign in with browser");
    expect(browserActions).toHaveLength(oauth || sso ? 1 : 0);
    expect(container.textContent?.includes("Other sign-in options")).toBe(Boolean(oauth && sso));
    expect(container.textContent).not.toContain("Use another browser sign-in");
    if (oauth || sso) {
      await click("Sign in with browser");
      if (oauth) {
        expect(mocks.oauth).toHaveBeenCalledWith(info.url, expect.any(AbortSignal), false);
        expect(mocks.sso).not.toHaveBeenCalled();
      } else {
        expect(mocks.sso).toHaveBeenCalledWith(info.url, null, expect.any(AbortSignal), false);
        expect(mocks.oauth).not.toHaveBeenCalled();
      }
    }
  });

  it("retains a working generic fallback after the preferred browser method fails", async () => {
    mocks.probe.mockResolvedValueOnce({ ...info, oauth: { supports_signup: false }, sso_flows: [] });
    mocks.oauth.mockRejectedValueOnce(new Error("Provider unavailable"));
    await choose("example.org");
    await click("Sign in with browser");
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(button("Other sign-in options").getAttribute("aria-expanded")).toBe("false");
    await click("Other sign-in options");
    mocks.sso.mockResolvedValueOnce({ Success: { client_id: "fallback@example.org" } });
    await click("Use another browser sign-in");
    expect(mocks.sso).toHaveBeenCalledWith(info.url, null, expect.any(AbortSignal), false);
    expect(success).toHaveBeenCalledOnce();
    expect(useClientStore.getState().pendingSecuritySetup).toBe("fallback@example.org");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it.each(["__oauth__", "__generic_sso__"])("preserves named provider %s without confusing its pending method", async (id) => {
    mocks.probe.mockResolvedValueOnce({
      ...info, oauth: { supports_signup: false },
      sso_flows: [{ id, name: "Company", icon_url: null }, { id: "other", name: "Other provider", icon_url: null }],
    });
    mocks.sso.mockImplementationOnce(() => new Promise(() => {}));
    await choose("example.org");
    expect(container.textContent).not.toContain("Continue with Company");
    await click("Other sign-in options");
    await click("Continue with Company");
    expect(mocks.sso).toHaveBeenCalledWith(info.url, id, expect.any(AbortSignal), false);
    expect(button("Continue with Company").querySelector(".animate-spin")).not.toBeNull();
    expect(button("Continue with Other provider").querySelector(".animate-spin")).toBeNull();
    expect(button("Sign in with browser").querySelector(".animate-spin")).toBeNull();
    await click("Cancel");
    expect(button("Other sign-in options").getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(button("Continue with Company"));
  });

  it("shows only password progress and rejects repeated or competing submissions in the same tick", async () => {
    mocks.probe.mockResolvedValueOnce({ ...info, oauth: { supports_signup: false } });
    let finish!: (result: unknown) => void;
    mocks.password.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await choose("example.org");
    await fill("password", "synthetic-password");
    const submitPassword = passwordSubmit();
    const browser = button("Sign in with browser");
    await act(async () => { submitPassword.click(); submitPassword.click(); browser.click(); });
    expect(mocks.password).toHaveBeenCalledOnce();
    expect(mocks.oauth).not.toHaveBeenCalled();
    expect(submitPassword.textContent).toBe("Signing in…");
    expect(submitPassword.querySelector(".animate-spin")).not.toBeNull();
    expect(browser.querySelector(".animate-spin")).toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => { finish("Cancelled"); });
    expect(submitPassword.textContent).toBe("Sign in");
    expect(submitPassword.disabled).toBe(false);
  });
});

describe.each(["oauth", "sso"] as const)("%s browser sign-in lifecycle", (method) => {
  const action = method === "oauth" ? "Sign in with browser" : "Continue with Company";
  const bridge = method === "oauth" ? mocks.oauth : mocks.sso;
  async function start() {
    mocks.probe.mockResolvedValueOnce({ ...info, oauth: { supports_signup: false } });
    await choose("example.org");
    if (method === "sso") await click("Other sign-in options");
    await click(action);
  }

  it.each(["Cancel", "Back", "Use another server", "Create account", "unmount", "account switch"])("cancels and ignores a late adoption after %s", async (exit) => {
    let finish!: (result: unknown) => void;
    bridge.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await start();
    const signIn = button(action);
    await act(async () => { signIn.click(); signIn.click(); });
    expect(bridge).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Finish signing in");
    expect(container.querySelectorAll('[role="status"]')).toHaveLength(1);
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(1);
    expect(passwordSubmit().textContent).toBe("Sign in");
    expect(passwordSubmit().disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>("#username")?.disabled).toBe(true);
    expect(container.querySelector<HTMLInputElement>("#password")?.disabled).toBe(true);
    expect(button("Forgot password?").disabled).toBe(true);
    const signal = bridge.mock.calls[0]![method === "oauth" ? 1 : 2] as AbortSignal;
    if (exit === "unmount") {
      await act(async () => { root.unmount(); }); mounted = false;
    } else if (exit === "account switch") {
      useClientStore.setState({ clientIds: ["existing"], activeClientId: null });
      await act(async () => { await useClientStore.getState().switchAccount("existing"); });
    } else { await click(exit); }
    if (exit === "Cancel") expect(document.activeElement).toBe(signIn);
    expect(signal.aborted).toBe(true);
    await act(async () => { finish({ Success: { client_id: "late" } }); });
    expect(success).not.toHaveBeenCalled();
    expect(useClientStore.getState().activeClientId).not.toBe("late");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
  });

  it("preserves provider context and an actionable error after failed browser login", async () => {
    bridge.mockRejectedValueOnce(new Error("Browser sign-in failed. Please try again."));
    await start();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Please try again");
    expect(container.textContent).toContain(info.url);
    expect(button(action).disabled).toBe(false);
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector(".animate-spin")).toBeNull();
    bridge.mockResolvedValueOnce({ AlreadyLoggedIn: { client_id: "existing@example.org" } });
    await click(action);
    expect(success).toHaveBeenCalledOnce();
    expect(useClientStore.getState().activeClientId).toBe("existing@example.org");
  });

  it.each(["success", "failure"])("ignores an old %s while another method is pending", async (outcome) => {
    let finish!: (result: unknown) => void;
    let fail!: (error: Error) => void;
    bridge.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    await start();
    await click("Cancel");
    const nextAction = method === "oauth" ? "Continue with Company" : "Sign in with browser";
    const nextBridge = method === "oauth" ? mocks.sso : mocks.oauth;
    if (method === "oauth") await click("Other sign-in options");
    let finishNext!: (result: unknown) => void;
    nextBridge.mockImplementationOnce(() => new Promise((resolve) => { finishNext = resolve; }));
    await click(nextAction);
    await act(async () => {
      if (outcome === "success") finish({ Success: { client_id: "stale@example.org" } });
      else fail(new Error("Old provider failure"));
    });
    expect(success).not.toHaveBeenCalled();
    expect(useClientStore.getState().isLoading).toBe(true);
    expect(useClientStore.getState().activeClientId).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelectorAll(".animate-spin")).toHaveLength(1);
    expect(button(nextAction).querySelector(".animate-spin")).not.toBeNull();
    expect(button(action).querySelector(".animate-spin")).toBeNull();
    await act(async () => { finishNext({ Success: { client_id: "current@example.org" } }); });
    expect(success).toHaveBeenCalledOnce();
    expect(useClientStore.getState().activeClientId).toBe("current@example.org");
  });
});
