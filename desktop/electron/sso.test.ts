import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ handle: vi.fn(), openExternal: vi.fn(), register: vi.fn() }));
vi.mock("electron", () => ({
  app: { setAsDefaultProtocolClient: electron.register },
  ipcMain: { handle: electron.handle },
  shell: { openExternal: electron.openExternal },
}));
vi.mock("./linux-portal", () => ({ registerLinuxSchemeHandler: vi.fn(() => false) }));

import { request } from "node:http";
import { BrowserSsoService, validateSsoHomeserverUrl } from "./sso";

const buildLoginUrl = vi.fn();

function invoke(channel: string, payload: unknown): Promise<unknown> {
  const registration = electron.handle.mock.calls.find(([name]) => name === channel);
  if (!registration) throw new Error(`Missing handler: ${channel}`);
  return Promise.resolve(registration[1]({}, payload));
}

async function callback(index = 0): Promise<URL> {
  await vi.waitFor(() => expect(electron.openExternal.mock.calls.length).toBeGreaterThan(index));
  const sso = new URL(electron.openExternal.mock.calls[index]![0] as string);
  const redirect = new URL(sso.searchParams.get("redirectUrl")!);
  redirect.searchParams.set("loginToken", "fixture-token");
  return redirect;
}

beforeEach(() => {
  vi.resetAllMocks();
  electron.register.mockReturnValue(true);
  electron.openExternal.mockResolvedValue(undefined);
  buildLoginUrl.mockImplementation(async (request: { homeserverUrl: string; redirectUrl: string; registration: boolean }) => {
    const url = new URL("/sdk-sso-fixture", request.homeserverUrl);
    url.searchParams.set("redirectUrl", request.redirectUrl);
    if (request.registration) url.searchParams.set("action", "register");
    return url.toString();
  });
});

afterEach(() => { vi.useRealTimers(); });

describe("browser SSO callback lifecycle", () => {
  function service() {
    const browser = new BrowserSsoService({
      buildLoginUrl,
      isDev: false,
      isTrustedIpcSender: () => true,
      linuxPortalDesktopFileName: "tungstn.desktop",
      showMainWindow: vi.fn(),
    });
    browser.registerIpc();
    return browser;
  }

  it("accepts a matching callback exactly once and rejects unsolicited or wrong-state callbacks", async () => {
    const browser = service();
    expect(browser.handleProtocolUrl("tungstn://sso/unknown?loginToken=fixture-token")).toBe(false);
    const pending = invoke("sso-login", { attemptId: "first", homeserverUrl: "https://example.org" });
    const url = await callback();
    const wrong = new URL(url);
    wrong.searchParams.set("state", "wrong");
    expect(browser.handleProtocolUrl(wrong.toString())).toBe(false);
    expect(browser.handleProtocolUrl(url.toString())).toBe(true);
    expect(await pending).toEqual({ loginToken: "fixture-token" });
    expect(browser.handleProtocolUrl(url.toString())).toBe(false);
  });

  it("cancels the matching attempt and cannot cancel a later handoff with its old ID", async () => {
    const browser = service();
    const first = invoke("sso-login", { attemptId: "first", homeserverUrl: "https://example.org" });
    const rejected = expect(first).rejects.toThrow("cancelled");
    const oldCallback = await callback();
    await invoke("sso-cancel", "first");
    await rejected;
    expect(browser.handleProtocolUrl(oldCallback.toString())).toBe(false);
    const second = invoke("sso-login", { attemptId: "second", homeserverUrl: "https://example.org" });
    await invoke("sso-cancel", "first");
    expect(browser.handleProtocolUrl((await callback(1)).toString())).toBe(true);
    expect(await second).toEqual({ loginToken: "fixture-token" });
  });

  it("rejects a concurrent browser start without replacing the pending callback", async () => {
    const browser = service();
    const first = invoke("sso-login", { attemptId: "first", homeserverUrl: "https://example.org" });
    await expect(invoke("sso-login", { attemptId: "second", homeserverUrl: "https://example.org" })).rejects.toThrow("already in progress");
    expect(browser.handleProtocolUrl((await callback()).toString())).toBe(true);
    await first;
  });

  it("validates the loopback callback before resolving the pending handoff", async () => {
    electron.register.mockReturnValue(false);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    service();
    const pending = invoke("sso-login", { attemptId: "local", homeserverUrl: "https://example.org" });
    await vi.waitFor(() => expect(electron.openExternal).toHaveBeenCalledOnce());
    const url = await callback();
    const wrong = new URL(url);
    wrong.searchParams.set("state", "wrong");
    expect((await fetch(wrong)).status).toBe(404);
    const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(url, { headers: { host: "foreign.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    expect(foreignHost).toBe(404);
    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toBe("default-src 'none'");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await pending).toEqual({ loginToken: "fixture-token" });
    warning.mockRestore();
  });

  it.each(["http://example.org/login", "mailto:alice@example.org", "matrix:roomid/test", "https://other.example/", "https://example.org/login?redirectUrl=https://other.example/"])(
    "rejects an unexpected system-browser target %s", async (target) => {
      buildLoginUrl.mockResolvedValueOnce(target);
      service();
      await expect(invoke("sso-login", { attemptId: "unsafe", homeserverUrl: "https://example.org" })).rejects.toThrow("Blocked SSO URL");
      expect(electron.openExternal).not.toHaveBeenCalled();
    },
  );

  it("recognizes an IPv6 loopback HTTP URL", () => {
    expect(validateSsoHomeserverUrl("http://[::1]:8000/").hostname).toBe("[::1]");
  });

  it("closes a cancelled loopback listener before opening a browser", async () => {
    electron.register.mockReturnValue(false);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    service();
    const pending = invoke("sso-login", { attemptId: "local", homeserverUrl: "https://example.org" });
    const rejected = expect(pending).rejects.toThrow("cancelled");
    await invoke("sso-cancel", "local");
    await rejected;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(electron.openExternal).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  it("passes registration intent and the native callback to core, then accepts its token once", async () => {
    const browser = service();
    const pending = invoke("sso-login", { attemptId: "signup", homeserverUrl: "https://provider.example/matrix/", registration: true });
    const url = await callback();
    expect(buildLoginUrl).toHaveBeenCalledWith({
      attemptId: "signup", homeserverUrl: "https://provider.example/matrix/", idpId: null,
      registration: true, redirectUrl: expect.stringMatching(/^tungstn:\/\/sso\/callback\?state=.+/),
    });
    expect(new URL(electron.openExternal.mock.calls[0]![0]).searchParams.get("action")).toBe("register");
    expect(browser.handleProtocolUrl(url.toString())).toBe(true);
    expect(await pending).toEqual({ loginToken: "fixture-token" });
    expect(browser.handleProtocolUrl(url.toString())).toBe(false);
  });

  it("rejects ambiguous or unexpected protocol callback targets without consuming the attempt", async () => {
    const browser = service();
    const pending = invoke("sso-login", { attemptId: "signup", homeserverUrl: "https://example.org", registration: true });
    const url = await callback();
    const invalid = [
      (u: URL) => { u.pathname = "/wrong"; },
      (u: URL) => { u.port = "123"; },
      (u: URL) => { u.username = "unexpected"; },
      (u: URL) => { u.hash = "fragment"; },
      (u: URL) => { u.searchParams.append("state", "second"); },
      (u: URL) => { u.searchParams.append("loginToken", "second"); },
      (u: URL) => { u.searchParams.set("error", "denied"); },
      (u: URL) => { u.searchParams.set("error_uri", "https://example.org/"); },
      (u: URL) => { u.searchParams.append("extra", "a"); u.searchParams.append("extra", "b"); },
    ];
    for (const mutate of invalid) {
      const bad = new URL(url);
      mutate(bad);
      expect(browser.handleProtocolUrl(bad.toString())).toBe(false);
    }
    expect(browser.handleProtocolUrl(url.toString())).toBe(true);
    await pending;
  });

  it.each([true, false])("does not open a retired handoff after async core preparation (protocol=%s)", async (protocol) => {
    electron.register.mockReturnValue(protocol);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    let finish!: (value: string) => void;
    buildLoginUrl.mockReturnValueOnce(new Promise<string>((resolve) => { finish = resolve; }));
    service();
    const pending = invoke("sso-login", { attemptId: "signup", homeserverUrl: "https://example.org", registration: true });
    const rejected = expect(pending).rejects.toThrow("cancelled");
    await vi.waitFor(() => expect(buildLoginUrl).toHaveBeenCalledOnce());
    await invoke("sso-cancel", "signup");
    await rejected;
    finish("https://example.org/late");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(electron.openExternal).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  it("expires registration and ignores its callback without affecting a subsequent attempt", async () => {
    vi.useFakeTimers();
    const browser = service();
    const pending = invoke("sso-login", { attemptId: "expired", homeserverUrl: "https://example.org", registration: true });
    const rejected = expect(pending).rejects.toThrow("timed out");
    await Promise.resolve();
    const url = await callback();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await rejected;
    expect(browser.handleProtocolUrl(url.toString())).toBe(false);
    const next = invoke("sso-login", { attemptId: "new", homeserverUrl: "https://example.org", registration: true });
    expect(browser.handleProtocolUrl(url.toString())).toBe(false);
    expect(browser.handleProtocolUrl((await callback(1)).toString())).toBe(true);
    await next;
  });

  it("rejects malformed registration intent before preparing or opening a browser", async () => {
    service();
    await expect(invoke("sso-login", { attemptId: "invalid", homeserverUrl: "https://example.org", registration: "true" })).rejects.toThrow("intent");
    expect(buildLoginUrl).not.toHaveBeenCalled();
    expect(electron.openExternal).not.toHaveBeenCalled();
  });
});
