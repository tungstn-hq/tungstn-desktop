// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClientStore } from "@/stores/client-store";
import { QrLoginReviewNotice } from "./qr-login-review";

const transport = vi.hoisted(() => ({ listQrLogins: vi.fn(), releaseQrLogin: vi.fn() }));
vi.mock("@/core/bridge/qr-login", () => transport);

const outcome = (result: unknown, local_cleanup_pending = false) => [{
  attempt_id: "one", progress: { stage: "finished", outcome: { result, local_cleanup_pending } },
}];

let container: HTMLDivElement;
let root: Root;
let platformDescriptor: PropertyDescriptor | undefined;
let visibilityDescriptor: PropertyDescriptor | undefined;

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find((element) => element.textContent === label);
  expect(found, label).toBeDefined();
  return found!;
}

async function click(label: string) { await act(async () => { button(label).click(); }); }
async function render() { await act(async () => { root.render(createElement(QrLoginReviewNotice)); }); }

beforeEach(() => {
  transport.listQrLogins.mockReset().mockResolvedValue(outcome({ Ok: "Cancelled" }));
  transport.releaseQrLogin.mockReset().mockResolvedValue(undefined);
  platformDescriptor = Object.getOwnPropertyDescriptor(window, "electronAPI");
  visibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
  Object.defineProperty(window, "electronAPI", { configurable: true, value: {} });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  if (platformDescriptor) Object.defineProperty(window, "electronAPI", platformDescriptor);
  else Reflect.deleteProperty(window, "electronAPI");
  if (visibilityDescriptor) Object.defineProperty(document, "visibilityState", visibilityDescriptor);
  else Reflect.deleteProperty(document, "visibilityState");
});

describe("QR cleanup review notice", () => {
  it("keeps review discoverable after Later and releases only through explicit acknowledgement", async () => {
    await render();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click("Review result");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("This QR sign-in was cancelled.");
    await click("Later");
    expect(transport.releaseQrLogin).not.toHaveBeenCalled();
    // Radix restores focus in its deferred focus-scope cleanup.
    await vi.waitFor(() => { expect(document.activeElement).toBe(button("Review result")); });
    await click("Review result");
    await click("I've reviewed this result");
    expect(transport.releaseQrLogin).toHaveBeenCalledWith("one");
    expect(container.textContent).toBe("");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shows both cleanup failures and retains instructions after a failed acknowledgement", async () => {
    transport.listQrLogins.mockResolvedValue(outcome({ Ok: { SsoCleanupFailed: {
      user_id: "@alice:example.org", device_id: "UNUSED-DEVICE",
    } } }, true));
    transport.releaseQrLogin.mockRejectedValueOnce(new Error("SENSITIVE-TOKEN"));
    await render();
    await click("Review result");
    const text = () => document.querySelector('[role="dialog"]')?.textContent;
    expect(text()).toContain("@alice:example.org");
    expect(text()).toContain("UNUSED-DEVICE");
    expect(text()).toContain("another signed-in app");
    expect(text()).toContain("local sign-in files");
    await click("I've reviewed this result");
    expect(text()).toContain("try acknowledging it again");
    expect(document.body.textContent).not.toContain("SENSITIVE-TOKEN");
    await click("I've reviewed this result");
    expect(transport.releaseQrLogin).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe("");
  });

  it("keeps terminal outcomes reviewable after Escape, Close, and unmount", async () => {
    await render();
    await click("Review result");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click("Review result");
    await click("Close");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click("Review result");
    await act(async () => { root.render(null); });
    expect(transport.releaseQrLogin).not.toHaveBeenCalled();
    await render();
    expect(container.textContent).toContain("result to review");
  });

  it("requires a separate review and acknowledgement for each retained outcome", async () => {
    transport.listQrLogins.mockResolvedValue([
      ...outcome({ Ok: "Cancelled" }),
      { attempt_id: "two", progress: { stage: "finished", outcome: {
        result: { Err: "saved_session_requires_reauthentication" }, local_cleanup_pending: false,
      } } },
    ]);
    await render();
    await click("Review result");
    await click("I've reviewed this result");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(transport.releaseQrLogin.mock.calls).toEqual([["one"]]);
    expect(container.textContent).toContain("result to review");
    await click("Review result");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("existing encryption files were kept");
    await click("I've reviewed this result");
    expect(transport.releaseQrLogin.mock.calls).toEqual([["one"], ["two"]]);
    expect(container.textContent).toBe("");
  });

  it("presents historical success without changing accounts or claiming current readiness", async () => {
    useClientStore.setState({ clientIds: ["current"], activeClientId: "current", isLoggedIn: true });
    const before = useClientStore.getState();
    transport.listQrLogins.mockResolvedValue(outcome({ Ok: { Success: { client_id: "retired" } } }));
    await render();
    await click("Review result");
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("previous QR sign-in completed");
    expect(document.body.textContent).not.toContain("retired");
    await click("I've reviewed this result");
    expect(useClientStore.getState()).toBe(before);
  });

  it.each([{ retained: [] }, { retained: outcome({ Ok: "Cancelled" }) }])("recovers a failed initial list quietly", async ({ retained }) => {
    vi.useFakeTimers();
    try {
      transport.listQrLogins.mockRejectedValueOnce(new Error("SENSITIVE-CODE")).mockResolvedValue(retained);
      await render();
      expect(container.textContent).toBe("");
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(transport.listQrLogins).toHaveBeenCalledTimes(2);
      expect(container.textContent).toEqual(retained.length ? expect.stringContaining("result to review") : "");
      expect(transport.releaseQrLogin).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("drops sensitive active progress and raw error text from terminal failures", async () => {
    transport.listQrLogins.mockResolvedValue([
      { attempt_id: "active", progress: { stage: "waiting_for_approval", user_code: "SENSITIVE-CODE" } },
      { attempt_id: "qr", progress: { stage: "showing_qr", bytes: [0, 255] } },
      ...outcome({ Ok: { Error: { message: "SENSITIVE-ERROR" } } }),
    ]);
    await render();
    await click("Review result");
    expect(document.body.textContent).toContain("did not finish");
    expect(document.body.textContent).not.toContain("SENSITIVE");
  });

  it("closes a review on hide, rechecks on show/focus, and never acknowledges during lifecycle changes", async () => {
    await render();
    await click("Review result");
    await act(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toBe("");
    await act(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(transport.listQrLogins).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(container.textContent).toContain("result to review");
    expect(transport.releaseQrLogin).not.toHaveBeenCalled();
  });

  it("does not query a missing Electron bridge", async () => {
    Reflect.deleteProperty(window, "electronAPI");
    await render();
    expect(container.textContent).toBe("");
    expect(transport.listQrLogins).not.toHaveBeenCalled();
  });
});
