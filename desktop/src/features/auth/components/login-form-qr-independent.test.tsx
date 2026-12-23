// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reserveQrLoginPresentation, useClientStore } from "@/stores/client-store";
import { LoginForm } from "./login-form";

const transport = vi.hoisted(() => ({
  beginQrLogin: vi.fn(), qrLoginStatus: vi.fn(), submitQrLoginCode: vi.fn(), cancelQrLogin: vi.fn(),
}));
vi.mock("@/core/bridge/qr-login", () => transport);

let root: Root;
let container: HTMLDivElement;
let platform: PropertyDescriptor | undefined;
let visibility: PropertyDescriptor | undefined;
const success = vi.fn();

beforeEach(() => {
  vi.stubEnv("DEV", true);
  vi.stubEnv("VITE_TUNGSTN_QR_RENDEZVOUS_URL", "https://relay.example.org/");
  platform = Object.getOwnPropertyDescriptor(window, "electronAPI");
  visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(window, "electronAPI", { configurable: true, value: {} });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  transport.beginQrLogin.mockReset().mockResolvedValue("entry");
  transport.qrLoginStatus.mockReset().mockResolvedValue({ stage: "confirm_code" });
  transport.submitQrLoginCode.mockReset().mockResolvedValue(undefined);
  transport.cancelQrLogin.mockReset().mockResolvedValue(undefined);
  success.mockClear();
  useClientStore.getState().resetTransientAuthState();
  useClientStore.setState({ homeserverInfo: null, clientIds: [], activeClientId: null, ssoCleanupFailures: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  if (platform) Object.defineProperty(window, "electronAPI", platform);
  else Reflect.deleteProperty(window, "electronAPI");
  if (visibility) Object.defineProperty(document, "visibilityState", visibility);
  else Reflect.deleteProperty(document, "visibilityState");
  vi.unstubAllEnvs();
});

async function render() {
  await act(async () => { root.render(<LoginForm onSuccess={success} renderHeader={(text) => <h1>{text}</h1>} />); });
}

function button(label: string) {
  const found = [...container.querySelectorAll("button")].find((element) => element.textContent === label);
  expect(found, label).toBeDefined();
  return found!;
}

async function click(label: string) {
  await act(async () => {
    button(label).click();
    if (label === "Try QR sign-in (development)") await import("./qr-login-flow");
  });
}

describe("independent LoginForm QR entry integration", () => {
  it.each(["production", "unconfigured", "web"])("does not expose the preview in %s", async (mode) => {
    if (mode === "production") vi.stubEnv("DEV", false);
    else if (mode === "unconfigured") vi.stubEnv("VITE_TUNGSTN_QR_RENDEZVOUS_URL", undefined);
    else Reflect.deleteProperty(window, "electronAPI");
    await render();
    expect(container.textContent).not.toContain("Try QR sign-in");
    expect(transport.beginQrLogin).not.toHaveBeenCalled();
  });

  it("resets prior auth ownership on mount and entry, and restores entry focus after Back", async () => {
    const beforeMount = reserveQrLoginPresentation();
    await render();
    expect(beforeMount.signal.aborted).toBe(true);
    const beforeEntry = reserveQrLoginPresentation();
    await click("Try QR sign-in (development)");
    expect(beforeEntry.signal.aborted).toBe(true);
    expect(container.querySelector("#homeserver")).toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Sign in with another device");
    expect(document.activeElement).toBe(container.querySelector("h2"));
    expect(transport.beginQrLogin).not.toHaveBeenCalled();
    await click("Back to sign-in");
    expect(document.activeElement).toBe(button("Try QR sign-in (development)"));
    expect(success).not.toHaveBeenCalled();
  });

  it("uses the live controller through entry and clears its ownership on auth reset", async () => {
    await render();
    await click("Try QR sign-in (development)");
    await click("Show QR code");
    expect(transport.beginQrLogin).toHaveBeenCalledExactlyOnceWith("https://relay.example.org/");
    expect(container.querySelector("input")).not.toBeNull();
    await act(async () => { useClientStore.getState().resetTransientAuthState(); });
    expect(container.querySelector("input")).toBeNull();
    expect(transport.cancelQrLogin).toHaveBeenCalledExactlyOnceWith("entry");
    await click("Back to sign-in");
    expect(document.activeElement).toBe(button("Try QR sign-in (development)"));
    expect(useClientStore.getState().activeClientId).toBeNull();
    expect(success).not.toHaveBeenCalled();
  });
});
