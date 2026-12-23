import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResult } from "@/core/types";

const mocks = vi.hoisted(() => ({
  invokeCore: vi.fn(),
  restoreSessionsWithStatus: vi.fn(),
  loginSsoToken: vi.fn(),
  completeOAuthLogin: vi.fn(),
  loginWithOAuth: vi.fn(),
  cancelOAuthLogin: vi.fn(),
  loginWithSso: vi.fn(),
  cancelSsoLogin: vi.fn(),
}));
vi.mock("../../generated/bindings", () => ({ commands: { restoreSessionsWithStatus: mocks.restoreSessionsWithStatus, loginSsoToken: mocks.loginSsoToken, completeOAuthLogin: mocks.completeOAuthLogin } }));
vi.mock("../platform/electron-api", () => ({ requireElectronApi: () => mocks }));
vi.mock("./common", () => ({ invokeCore: mocks.invokeCore, unwrap: (result: { data: unknown }) => result.data }));

import { loginSso, loginOAuth, restoreSessions } from "./auth";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.invokeCore.mockResolvedValue("attempt");
  mocks.cancelSsoLogin.mockResolvedValue(undefined);
});

describe("session restore responses", () => {
  it("accepts a legacy account list and a partial restore report", async () => {
    mocks.restoreSessionsWithStatus.mockResolvedValueOnce({ data: ["active"] });
    expect(await restoreSessions()).toEqual({ client_ids: ["active"], needs_retry: false });
    const partial = { client_ids: ["active"], needs_retry: true };
    mocks.restoreSessionsWithStatus.mockResolvedValueOnce({ data: partial });
    expect(await restoreSessions()).toEqual(partial);
  });

  it("rejects an incomplete reply before it can clear the workspace", async () => {
    mocks.restoreSessionsWithStatus.mockResolvedValueOnce({ data: { client_ids: [] } });
    await expect(restoreSessions()).rejects.toThrow("Invalid session restore response");
  });
});

describe("SSO handoff", () => {
  it.each([false, true])("does not exchange a late browser callback after cancellation (registration=%s)", async (registration) => {
    const callback = deferred<{ loginToken: string }>();
    mocks.loginWithSso.mockReturnValue(callback.promise);
    const controller = new AbortController();
    const login = loginSso("https://example.org", null, controller.signal, registration);
    await vi.waitFor(() => expect(mocks.loginWithSso).toHaveBeenCalledOnce());
    controller.abort();
    callback.resolve({ loginToken: "fixture-token" });
    expect(await login).toBe("Cancelled");
    expect(mocks.loginSsoToken).not.toHaveBeenCalled();
    expect(mocks.invokeCore).toHaveBeenCalledWith("cancel_sso_login", { attemptId: "attempt" });
    expect(mocks.cancelSsoLogin).toHaveBeenCalledWith("attempt");
  });

  it.each([false, true])("cancels an exchange in core and preserves its cleanup-failure outcome (registration=%s)", async (registration) => {
    mocks.loginWithSso.mockResolvedValue({ loginToken: "fixture-token" });
    const exchange = deferred<{ data: LoginResult }>();
    mocks.loginSsoToken.mockReturnValue(exchange.promise);
    const controller = new AbortController();
    const login = loginSso("https://example.org", "provider", controller.signal, registration);
    await vi.waitFor(() => expect(mocks.loginSsoToken).toHaveBeenCalledWith("attempt", "https://example.org", "fixture-token"));
    controller.abort();
    const failure: LoginResult = { SsoCleanupFailed: { user_id: "@alice:example.org", device_id: "UNUSED" } };
    exchange.resolve({ data: failure });
    expect(await login).toEqual(failure);
    expect(mocks.invokeCore).toHaveBeenCalledWith("cancel_sso_login", { attemptId: "attempt" });
  });

  it.each([false, true])("does not open a browser if cancelled while creating the core attempt (registration=%s)", async (registration) => {
    const begin = deferred<string>();
    mocks.invokeCore.mockReturnValueOnce(begin.promise);
    const controller = new AbortController();
    const login = loginSso("https://example.org", null, controller.signal, registration);
    controller.abort();
    begin.resolve("attempt");
    expect(await login).toBe("Cancelled");
    expect(mocks.loginWithSso).not.toHaveBeenCalled();
    expect(mocks.invokeCore).toHaveBeenCalledWith("cancel_sso_login", { attemptId: "attempt" });
  });

  it("completes browser registration through the same single-use core exchange", async () => {
    mocks.loginWithSso.mockResolvedValue({ loginToken: "fixture-token" });
    mocks.loginSsoToken.mockResolvedValue({ data: { Success: { client_id: "created" } } });
    expect(await loginSso("https://example.org", null, undefined, true)).toEqual({ Success: { client_id: "created" } });
    expect(mocks.loginWithSso).toHaveBeenCalledWith({ attemptId: "attempt", homeserverUrl: "https://example.org", idpId: null, registration: true });
    expect(mocks.loginSsoToken).toHaveBeenCalledExactlyOnceWith("attempt", "https://example.org", "fixture-token");
    expect(mocks.cancelSsoLogin).toHaveBeenCalledWith("attempt");
  });
});


describe("OAuth handoff", () => {
  it("does not exchange a late callback after cancellation", async () => {
    const callback = deferred<{ callbackUrl: string }>();
    mocks.loginWithOAuth.mockReturnValue(callback.promise);
    const controller = new AbortController();
    const pending = loginOAuth("https://example.org", controller.signal, true);
    await vi.waitFor(() => expect(mocks.loginWithOAuth).toHaveBeenCalledWith({ attemptId: "attempt", homeserverUrl: "https://example.org", registration: true }));
    controller.abort();
    callback.resolve({ callbackUrl: "http://127.0.0.1:1234/oauth/callback?code=synthetic" });
    expect(await pending).toBe("Cancelled");
    expect(mocks.completeOAuthLogin).not.toHaveBeenCalled();
    expect(mocks.invokeCore).toHaveBeenCalledWith("cancel_oauth_login", { attemptId: "attempt" });
    expect(mocks.cancelOAuthLogin).toHaveBeenCalledWith("attempt");
  });

  it("preserves a cleanup failure after cancelling an exchange", async () => {
    mocks.loginWithOAuth.mockResolvedValue({ callbackUrl: "synthetic-callback" });
    const exchange = deferred<{ data: LoginResult }>();
    mocks.completeOAuthLogin.mockReturnValue(exchange.promise);
    const controller = new AbortController();
    const pending = loginOAuth("https://example.org", controller.signal);
    await vi.waitFor(() => expect(mocks.completeOAuthLogin).toHaveBeenCalledWith("attempt", "synthetic-callback"));
    controller.abort();
    const result = { SsoCleanupFailed: { user_id: "", device_id: "" } };
    exchange.resolve({ data: result });
    expect(await pending).toEqual(result);
  });

  it("returns the adopted account and releases the native attempt", async () => {
    mocks.loginWithOAuth.mockResolvedValue({ callbackUrl: "synthetic-callback" });
    mocks.completeOAuthLogin.mockResolvedValue({ data: { Success: { client_id: "created" } } });
    expect(await loginOAuth("https://example.org", undefined, true)).toEqual({ Success: { client_id: "created" } });
    expect(mocks.completeOAuthLogin).toHaveBeenCalledExactlyOnceWith("attempt", "synthetic-callback");
    expect(mocks.cancelOAuthLogin).toHaveBeenCalledWith("attempt");
  });
});
