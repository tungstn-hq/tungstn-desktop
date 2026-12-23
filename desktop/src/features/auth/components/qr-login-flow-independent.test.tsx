// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClientStore } from "@/stores/client-store";
import QrLoginFlow from "./qr-login-flow";

const bridge = vi.hoisted(() => ({
  beginQrLogin: vi.fn(), qrLoginStatus: vi.fn(), submitQrLoginCode: vi.fn(),
  cancelQrLogin: vi.fn(), logout: vi.fn(),
}));
vi.mock("@/core/bridge/qr-login", () => bridge);
vi.mock("@/core/bridge/auth", async (original) => ({ ...await original<object>(), logout: bridge.logout }));

let container: HTMLDivElement;
let root: Root;
let visibility: PropertyDescriptor | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  bridge.beginQrLogin.mockReset().mockResolvedValue("independent");
  bridge.qrLoginStatus.mockReset();
  bridge.submitQrLoginCode.mockReset().mockResolvedValue(undefined);
  bridge.cancelQrLogin.mockReset().mockResolvedValue(undefined);
  bridge.logout.mockReset().mockRejectedValue(new Error("Synthetic logout failure"));
  visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  useClientStore.getState().resetTransientAuthState();
  useClientStore.setState({ clientIds: ["a"], activeClientId: "a", isLoading: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  if (visibility) Object.defineProperty(document, "visibilityState", visibility);
  else Reflect.deleteProperty(document, "visibilityState");
  vi.useRealTimers();
});

async function start() {
  await act(async () => { root.render(<QrLoginFlow rendezvousUrl="https://relay.example.org/" onClose={() => {}} />); });
  await act(async () => {
    [...container.querySelectorAll("button")].find((button) => button.textContent === "Show QR code")!.click();
  });
}

describe("independent auth ownership exits", () => {
  it.each(["confirm_code", "waiting_for_approval"] as const)("logout clears %s immediately, even when logout itself fails", async (stage) => {
    bridge.qrLoginStatus.mockResolvedValue({ stage, user_code: "PRIVATE-APPROVAL" });
    await start();
    if (stage === "confirm_code") {
      await act(async () => {
        const input = container.querySelector("input")!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "07");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(container.querySelector("input")?.value).toBe("07");
    } else expect(container.textContent).toContain("PRIVATE-APPROVAL");
    await act(async () => { await useClientStore.getState().logout("a").catch(() => {}); });
    expect(container.querySelector("input")).toBeNull();
    expect(container.textContent).not.toContain("PRIVATE-APPROVAL");
    expect(bridge.cancelQrLogin).toHaveBeenCalledExactlyOnceWith("independent");
    expect(bridge.submitQrLoginCode).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(bridge.qrLoginStatus).toHaveBeenCalledOnce();
  });

  it.each(["hidden", "logout"] as const)("cancels a delayed begin after %s without presenting its payload", async (exit) => {
    const pending = deferred<string>();
    bridge.beginQrLogin.mockReturnValueOnce(pending.promise);
    bridge.qrLoginStatus.mockResolvedValue({ stage: "waiting_for_approval", user_code: "PRIVATE-APPROVAL" });
    await start();
    await act(async () => {
      if (exit === "hidden") {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      } else await useClientStore.getState().logout("a").catch(() => {});
    });
    await act(async () => { pending.resolve("late"); });
    expect(bridge.cancelQrLogin).toHaveBeenCalledExactlyOnceWith("late");
    expect(bridge.qrLoginStatus).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("PRIVATE-APPROVAL");
    expect(container.textContent).toContain("no longer active");
  });
});
