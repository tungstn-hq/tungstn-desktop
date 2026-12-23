// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClientStore } from "@/stores/client-store";
import QrLoginFlow from "./qr-login-flow";
import { QrLoginReviewNotice } from "./qr-login-review";

const transport = vi.hoisted(() => ({
  beginQrLogin: vi.fn(), qrLoginStatus: vi.fn(), submitQrLoginCode: vi.fn(), cancelQrLogin: vi.fn(),
  listQrLogins: vi.fn(), releaseQrLogin: vi.fn(), continueQrLogin: vi.fn(),
}));
vi.mock("@/core/bridge/qr-login", () => transport);
vi.mock("@/core/bridge/profile", () => ({ getMyProfile: vi.fn().mockResolvedValue(null) }));

let container: HTMLDivElement;
let root: Root;
let visibility: PropertyDescriptor | undefined;
let platform: PropertyDescriptor | undefined;
const onClose = vi.fn();
const canvasContext = { fillStyle: "", fillRect: vi.fn(), clearRect: vi.fn() };

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find((element) => element.textContent === label);
  expect(found, label).toBeDefined();
  return found!;
}
async function click(label: string) { await act(async () => { button(label).click(); }); }
async function tick() { await act(async () => { await vi.advanceTimersByTimeAsync(1000); }); }
async function fill(value: string) {
  const input = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function render() {
  await act(async () => { root.render(<><QrLoginFlow rendezvousUrl="https://relay.example.org/" onClose={onClose} /><QrLoginReviewNotice /></>); });
}

beforeEach(() => {
  vi.useFakeTimers();
  onClose.mockClear();
  transport.beginQrLogin.mockReset().mockResolvedValue("one");
  transport.qrLoginStatus.mockReset().mockResolvedValue({ stage: "showing_qr", bytes: [0, 255, 128] });
  transport.submitQrLoginCode.mockReset().mockResolvedValue(undefined);
  transport.cancelQrLogin.mockReset().mockResolvedValue(undefined);
  transport.listQrLogins.mockReset().mockResolvedValue([]);
  transport.releaseQrLogin.mockReset().mockResolvedValue(undefined);
  transport.continueQrLogin.mockReset().mockResolvedValue({ status: "unavailable" });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(canvasContext as unknown as CanvasRenderingContext2D);
  canvasContext.clearRect.mockClear();
  visibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  platform = Object.getOwnPropertyDescriptor(window, "electronAPI");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(window, "electronAPI", { configurable: true, value: {} });
  useClientStore.getState().resetTransientAuthState();
  useClientStore.setState({ clientIds: ["a", "b"], activeClientId: "a", pendingSecuritySetup: null, isLoading: false });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  if (visibility) Object.defineProperty(document, "visibilityState", visibility);
  else Reflect.deleteProperty(document, "visibilityState");
  if (platform) Object.defineProperty(window, "electronAPI", platform);
  else Reflect.deleteProperty(window, "electronAPI");
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("development QR screen", () => {
  it("opens a freshly reconciled account through shared security setup and keeps its result for review", async () => {
    transport.continueQrLogin.mockResolvedValue({ status: "current", client_id: "fresh", newly_signed_in: true });
    transport.qrLoginStatus.mockResolvedValue({ stage: "finished", outcome: {
      result: { Ok: { Success: { client_id: "historical-do-not-select" } } },
      local_cleanup_pending: false, sync_started: true,
    } });
    await render();
    await click("Show QR code");
    expect(transport.continueQrLogin).toHaveBeenCalledExactlyOnceWith("one");
    expect(useClientStore.getState()).toMatchObject({ activeClientId: "fresh", pendingSecuritySetup: "fresh" });
    expect(useClientStore.getState().clientIds).not.toContain("historical-do-not-select");
    expect(transport.releaseQrLogin).not.toHaveBeenCalled();
  });

  it("offers a labelled retry when continuation fails and explains an unavailable session", async () => {
    transport.continueQrLogin.mockRejectedValueOnce(new Error("SENSITIVE")).mockResolvedValueOnce({ status: "unavailable" });
    transport.qrLoginStatus.mockResolvedValue({ stage: "finished", outcome: {
      result: { Ok: { Success: { client_id: "historical" } } }, local_cleanup_pending: false, sync_started: true,
    } });
    await render();
    await click("Show QR code");
    expect(container.textContent).toContain("could not check whether that account is still available");
    expect(container.textContent).not.toContain("SENSITIVE");
    await click("Retry opening account");
    expect(container.textContent).toContain("signed out or replaced");
    expect(useClientStore.getState().activeClientId).toBe("a");
    await click("Back to sign-in");
    expect(onClose).toHaveBeenCalledOnce();
    expect(transport.releaseQrLogin).not.toHaveBeenCalled();
  });

  it("describes peer-selected accounts, requires explicit begin, and renders a labelled canvas without raw payload attributes", async () => {
    await render();
    expect(transport.beginQrLogin).not.toHaveBeenCalled();
    expect(container.textContent).toContain("That device chooses the account and its server");
    expect(container.textContent).toContain("opens device security setup when needed");
    expect(document.activeElement).toBe(container.querySelector("h2"));
    await click("Show QR code");
    expect(transport.beginQrLogin).toHaveBeenCalledWith("https://relay.example.org/");
    const canvas = container.querySelector("canvas");
    expect(canvas?.getAttribute("role")).toBe("img");
    expect(canvas?.getAttribute("aria-label")).toContain("other device");
    expect(container.innerHTML).not.toContain("0,255,128");
    expect(canvasContext.fillRect).toHaveBeenCalled();
  });

  it("associates code hints/errors, accepts pasted leading zeros, and submits only once", async () => {
    transport.qrLoginStatus.mockResolvedValue({ stage: "confirm_code" });
    await render();
    await click("Show QR code");
    const input = container.querySelector("input")!;
    expect(document.activeElement).toBe(input);
    expect(container.querySelector("label")?.htmlFor).toBe(input.id);
    await fill("0");
    await click("Confirm check code");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const errorId = input.getAttribute("aria-describedby")?.split(" ")[1];
    expect(document.getElementById(errorId!)?.textContent).toContain("exactly two digits");
    await tick();
    expect(document.getElementById(errorId!)).not.toBeNull();
    await fill("00");
    expect(document.getElementById(errorId!)).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBe("false");
    transport.qrLoginStatus.mockResolvedValue({ stage: "waiting_for_approval", user_code: "TEST-ONLY" });
    await click("Confirm check code");
    expect(transport.submitQrLoginCode).toHaveBeenCalledExactlyOnceWith("one", 0);
    expect(container.querySelector("input")).toBeNull();
    expect(container.textContent).toContain("TEST-ONLY");
    expect(container.querySelector('[value="TEST-ONLY"]')).toBeNull();
    transport.qrLoginStatus.mockResolvedValue({ stage: "receiving_secrets" });
    await tick();
    expect(container.textContent).not.toContain("TEST-ONLY");
    expect(container.textContent).toContain("Waiting for sign-in to finish");
  });

  it.each(["hide", "auth reset", "account switch", "unmount"])("clears sensitive presentation and cancels after %s", async (exit) => {
    await render();
    await click("Show QR code");
    if (exit === "hide") {
      await act(async () => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
    } else if (exit === "auth reset") {
      await act(async () => { useClientStore.getState().resetTransientAuthState(); });
    } else if (exit === "account switch") {
      await act(async () => { await useClientStore.getState().switchAccount("b"); });
    } else {
      await act(async () => { root.render(null); });
    }
    expect(container.querySelector("canvas")).toBeNull();
    expect(canvasContext.clearRect).toHaveBeenCalled();
    expect(transport.cancelQrLogin).toHaveBeenCalledWith("one");
    expect(transport.releaseQrLogin).not.toHaveBeenCalled();
    await tick();
    expect(transport.qrLoginStatus).toHaveBeenCalledOnce();
  });

  it("hands terminal cleanup to the above-route reviewer without selecting an account", async () => {
    await render();
    await click("Show QR code");
    const progress = { stage: "finished", outcome: { result: { Ok: { SsoCleanupFailed: {
      user_id: "@fixture:example.org", device_id: "SYNTHETIC-UNUSED",
    } } }, local_cleanup_pending: true, sync_started: false } };
    transport.qrLoginStatus.mockResolvedValue(progress);
    transport.listQrLogins.mockResolvedValue([{ attempt_id: "one", progress }]);
    await tick();
    expect(container.querySelector("canvas")).toBeNull();
    expect(container.textContent).toContain("This attempt has ended");
    expect(useClientStore.getState().activeClientId).toBe("a");
    await click("Review result");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("SYNTHETIC-UNUSED");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("local sign-in files");
    await click("Later");
    expect(transport.releaseQrLogin).not.toHaveBeenCalled();
    await click("Review result");
    await click("I've reviewed this result");
    expect(transport.releaseQrLogin).toHaveBeenCalledExactlyOnceWith("one");
  });

  it("keeps retry and cancel available after a failed check while hiding the old code", async () => {
    await render();
    await click("Show QR code");
    transport.qrLoginStatus.mockRejectedValueOnce(new Error("SENSITIVE"));
    await tick();
    expect(container.querySelector("canvas")).toBeNull();
    expect(container.textContent).not.toContain("SENSITIVE");
    await click("Retry checking");
    expect(container.querySelector("canvas")).not.toBeNull();
    await click("Cancel");
    expect(onClose).toHaveBeenCalledOnce();
    expect(transport.cancelQrLogin).toHaveBeenCalledWith("one");
  });
});
