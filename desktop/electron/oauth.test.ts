import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ handle: vi.fn(), openExternal: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { handle: electron.handle }, shell: { openExternal: electron.openExternal } }));
import { BrowserOAuthService } from "./oauth";

const prepareLogin = vi.fn();
const services: BrowserOAuthService[] = [];
const request = { attemptId: "first", homeserverUrl: "https://provider.example", registration: false };
const issuer = "https://issuer.example/";

function prepared(redirectUrl: string) {
  const url = new URL("https://issuer.example/authorize");
  url.searchParams.set("state", "synthetic-state");
  url.searchParams.set("redirect_uri", redirectUrl);
  return { authorization_url: url.href, state: "synthetic-state", issuer };
}

function service(trusted = true) {
  const browser = new BrowserOAuthService({ prepareLogin, isTrustedIpcSender: () => trusted, showMainWindow: vi.fn() });
  browser.registerIpc();
  services.push(browser);
  return browser;
}

async function invoke(channel: string, payload: unknown): Promise<unknown> {
  const registration = electron.handle.mock.calls.find(([name]) => name === channel);
  if (!registration) throw new Error("Missing handler");
  return registration[1]({}, payload);
}

async function callback(index = 0) {
  await vi.waitFor(() => expect(electron.openExternal.mock.calls.length).toBeGreaterThan(index));
  const authorization = new URL(electron.openExternal.mock.calls[index]![0] as string);
  const result = new URL(authorization.searchParams.get("redirect_uri")!);
  result.searchParams.set("state", "synthetic-state");
  result.searchParams.set("iss", issuer);
  result.searchParams.set("code", "synthetic-code");
  return result;
}

beforeEach(() => {
  vi.resetAllMocks();
  electron.openExternal.mockResolvedValue(undefined);
  prepareLogin.mockImplementation(async ({ redirectUrl }: { redirectUrl: string }) => prepared(redirectUrl));
});
afterEach(() => {
  services.splice(0).forEach((browser) => browser.cancelPendingLogin());
  vi.useRealTimers();
});

describe("native OAuth loopback handoff", () => {
  it("uses the SDK state and ephemeral loopback port and consumes a matching response once", async () => {
    service();
    const pending = invoke("oauth-login", { ...request, registration: true });
    const url = await callback();
    expect(url.hostname).toBe("127.0.0.1");
    expect(Number(url.port)).toBeGreaterThan(0);
    expect(prepareLogin).toHaveBeenCalledWith({ ...request, registration: true, redirectUrl: `${url.origin}/oauth/callback` });
    const wrong = new URL(url);
    wrong.searchParams.set("state", "wrong");
    expect((await fetch(wrong)).status).toBe(404);
    wrong.searchParams.set("state", "synthetic-state");
    wrong.pathname = "/other";
    expect((await fetch(wrong)).status).toBe(404);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("synthetic-code");
    expect(await pending).toEqual({ callbackUrl: url.href });
    await expect(fetch(url)).rejects.toThrow();
  });

  it.each(["issuer", "missing issuer", "duplicate issuer", "duplicate state", "code and error", "empty code"])("rejects a %s before returning a code", async (kind) => {
    service();
    const pending = invoke("oauth-login", request);
    const rejected = expect(pending).rejects.toThrow("could not be verified");
    const url = await callback();
    if (kind === "issuer") url.searchParams.set("iss", "https://other.example/");
    if (kind === "missing issuer") url.searchParams.delete("iss");
    if (kind === "duplicate issuer") url.searchParams.append("iss", issuer);
    if (kind === "duplicate state") url.searchParams.append("state", "synthetic-state");
    if (kind === "code and error") url.searchParams.set("error", "access_denied");
    if (kind === "empty code") url.searchParams.set("code", "");
    expect((await fetch(url)).status).toBe(400);
    await rejected;
  });

  it("validates issuer on error callbacks and never renders provider error text", async () => {
    service();
    const pending = invoke("oauth-login", request);
    const url = await callback();
    url.searchParams.delete("code");
    url.searchParams.set("error", "access_denied");
    url.searchParams.set("error_description", "untrusted provider detail");
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("untrusted provider detail");
    expect(await pending).toEqual({ callbackUrl: url.href });
  });

  it("cancels preparation without opening a late browser and does not cancel a newer attempt", async () => {
    service();
    let resolve!: (value: ReturnType<typeof prepared>) => void;
    prepareLogin.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const first = invoke("oauth-login", request);
    const rejected = expect(first).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(prepareLogin).toHaveBeenCalledOnce());
    const oldRedirect = prepareLogin.mock.calls[0]![0].redirectUrl;
    await invoke("oauth-cancel", "first");
    await rejected;
    const second = invoke("oauth-login", { ...request, attemptId: "second" });
    resolve(prepared(oldRedirect));
    await invoke("oauth-cancel", "first");
    const url = await callback();
    expect(electron.openExternal).toHaveBeenCalledOnce();
    expect((await fetch(url)).status).toBe(200);
    await second;
  });

  it("expires and closes the listener", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    service();
    const pending = invoke("oauth-login", request);
    const rejected = expect(pending).rejects.toThrow("timed out");
    await callback();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await rejected;
  });

  it("rejects untrusted IPC without preparing authorization", async () => {
    service(false);
    await expect(invoke("oauth-login", request)).rejects.toThrow("untrusted sender");
    expect(prepareLogin).not.toHaveBeenCalled();
  });

  it("closes the listener after browser-launch failure and allows retry", async () => {
    service();
    electron.openExternal.mockRejectedValueOnce(new Error("launch failed with untrusted detail"));
    await expect(invoke("oauth-login", request)).rejects.toThrow("Unable to open browser sign-in");
    const retry = invoke("oauth-login", { ...request, attemptId: "retry" });
    expect((await fetch(await callback(1))).status).toBe(200);
    await retry;
  });
});
