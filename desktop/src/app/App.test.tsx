// @vitest-environment happy-dom

import { createElement, type ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const qrReviewTransport = vi.hoisted(() => ({ listQrLogins: vi.fn(), releaseQrLogin: vi.fn() }));
vi.mock("@/core/bridge/qr-login", () => qrReviewTransport);

// Stub out the lazy app view and preference hook — they have their own dependency trees.
vi.mock("@/app/app-view", () => ({
  AppView: ({ sessionRestoreNotice }: { sessionRestoreNotice?: ReactNode }) => createElement("div", { "data-testid": "app-view" }, sessionRestoreNotice),
}));
vi.mock("@/hooks/use-preference", () => ({
  preferenceKeys: new Proxy<Record<string, string>>(
    {},
    {
      get: (_target, key) => String(key),
    },
  ),
  useApplyAppearancePreferences: () => {},
  usePreference: (_key: string, fallback: unknown) => ({
    value: fallback,
    setValue: vi.fn(),
    isLoading: false,
  }),
}));

import { useClientStore } from "@/stores/client-store";
import { App } from "./App";

// A no-op that lets us drive isRestoring manually.
const mockRestoreSessions = vi.fn();
let electronApiDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  mockRestoreSessions.mockReset();
  qrReviewTransport.listQrLogins.mockReset().mockResolvedValue([]);
  qrReviewTransport.releaseQrLogin.mockReset().mockResolvedValue(undefined);
  electronApiDescriptor = Object.getOwnPropertyDescriptor(window, "electronAPI");
  Object.defineProperty(window, "electronAPI", {
    configurable: true,
    value: {
      coreCommands: new Proxy<Record<string, () => Promise<null>>>(
        {},
        {
          get: () => vi.fn(async () => null),
        },
      ),
      onAppCommand: vi.fn(() => vi.fn()),
      onCoreEvent: vi.fn(() => vi.fn()),
    },
  });
  useClientStore.setState({
    isLoggedIn: false,
    isRestoring: true,
    hasRestored: false,
    restoreNeedsRetry: false,
    restoreSessions: mockRestoreSessions,
  });
});

describe("App loading screen", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    if (electronApiDescriptor) {
      Object.defineProperty(window, "electronAPI", electronApiDescriptor);
    } else {
      Reflect.deleteProperty(window, "electronAPI");
    }
  });

  it("renders the loading screen on initial mount", async () => {
    await act(async () => { root.render(createElement(App)); });
    expect(container.textContent).toContain("Tungstn");
  });

  it("renders the loading screen without the Electron preload bridge", async () => {
    Reflect.deleteProperty(window, "electronAPI");
    await act(async () => { root.render(createElement(App)); });
    expect(container.textContent).toContain("Tungstn");
  });

  it("loading screen does not have the exit class while the session is restoring", async () => {
    await act(async () => { root.render(createElement(App)); });
    expect(container.querySelector(".app-loading-exit")).toBeNull();
  });

  it("does not render the app view before auth restore completes", async () => {
    await act(async () => { root.render(createElement(App)); });
    expect(container.querySelector('[data-testid="app-view"]')).toBeNull();
  });

  it("shows retry when saved sessions are unavailable and keeps login hidden during retry", async () => {
    await act(async () => {
      useClientStore.setState({ isRestoring: false, restoreNeedsRetry: true });
      root.render(createElement(App));
    });
    expect(container.querySelector('[data-testid="app-view"]')).toBeNull();
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    expect(retry).toBeDefined();
    const statusPanel = container.querySelector<HTMLElement>('[data-slot="status-panel"]');
    expect(statusPanel?.className.split(/\s+/)).toContain("rounded-sm");
    expect(statusPanel?.className.split(/\s+/)).toContain("border");
    await act(async () => { retry!.click(); });
    expect(mockRestoreSessions).toHaveBeenCalledTimes(2);
    await act(async () => { useClientStore.setState({ isRestoring: true }); });
    expect(retry?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="app-view"]')).toBeNull();
  });

  it("keeps healthy account view mounted through a partial retry", async () => {
    await act(async () => {
      useClientStore.setState({ isRestoring: false, isLoggedIn: true, activeClientId: "healthy", restoreNeedsRetry: true });
      root.render(createElement(App));
    });
    const appView = container.querySelector('[data-testid="app-view"]');
    expect(appView?.textContent).toContain("Retry");
    await act(async () => { useClientStore.setState({ isRestoring: true }); });
    expect(container.querySelector('[data-testid="app-view"]')).toBe(appView);
  });

  it("checks retained QR results after restore and retains them across account and login view changes", async () => {
    qrReviewTransport.listQrLogins.mockResolvedValue([{
      attempt_id: "retained",
      progress: { stage: "finished", outcome: { result: { Ok: "Cancelled" }, local_cleanup_pending: false } },
    }]);
    await act(async () => { root.render(createElement(App)); });
    expect(qrReviewTransport.listQrLogins).not.toHaveBeenCalled();

    await act(async () => {
      useClientStore.setState({ isRestoring: false, isLoggedIn: true, activeClientId: "first" });
    });
    expect(container.textContent).toContain("A previous QR sign-in has a result to review.");
    await act(async () => { useClientStore.setState({ activeClientId: "second" }); });
    await act(async () => { useClientStore.setState({ isLoggedIn: false, activeClientId: null }); });
    expect(container.textContent).toContain("A previous QR sign-in has a result to review.");
    expect(qrReviewTransport.listQrLogins).toHaveBeenCalledTimes(1);
    expect(qrReviewTransport.releaseQrLogin).not.toHaveBeenCalled();
    await act(async () => { root.render(null); });
    expect(qrReviewTransport.releaseQrLogin).not.toHaveBeenCalled();
  });

  it("starts exiting when restore completes and the user is not logged in", async () => {
    await act(async () => { root.render(createElement(App)); });

    await act(async () => {
      useClientStore.setState({ isRestoring: false, isLoggedIn: false });
    });

    expect(container.querySelector('[data-testid="app-view"]')).not.toBeNull();
    expect(container.querySelector(".app-loading-exit")).not.toBeNull();
  });

  it("starts exiting when restore completes and the user is logged in", async () => {
    await act(async () => { root.render(createElement(App)); });

    await act(async () => {
      useClientStore.setState({ isRestoring: false, isLoggedIn: true });
    });

    expect(container.querySelector('[data-testid="app-view"]')).not.toBeNull();
    expect(container.querySelector(".app-loading-exit")).not.toBeNull();
  });

  it("unmounts the loading screen after the exit animation ends", async () => {
    await act(async () => { root.render(createElement(App)); });

    await act(async () => {
      useClientStore.setState({ isRestoring: false, isLoggedIn: false });
    });

    const overlay = container.querySelector(".app-loading-exit") as HTMLElement;
    expect(overlay).not.toBeNull();

    await act(async () => {
      overlay.dispatchEvent(new Event("animationend", { bubbles: true }));
    });

    expect(container.textContent).not.toContain("Tungstn");
  });
});
