// @vitest-environment happy-dom

import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const lifecycle = vi.hoisted(() => ({
  mainMountCount: 0,
  mainUnmountCount: 0,
}));

vi.mock("@/features/auth/components/login-page", () => ({
  LoginPage: () => createElement("div", { "data-testid": "login-page" }, "Login"),
}));

vi.mock("@/features/shell/components/main-page", () => ({
  MainPage: ({ sessionRestoreNotice }: { sessionRestoreNotice?: ReactNode }) => {
    useEffect(() => {
      lifecycle.mainMountCount += 1;
      return () => {
        lifecycle.mainUnmountCount += 1;
      };
    }, []);
    return createElement("div", { "data-testid": "main-page" }, sessionRestoreNotice);
  },
}));

import { AppView } from "./app-view";

describe("AppView", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    lifecycle.mainMountCount = 0;
    lifecycle.mainUnmountCount = 0;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });

  async function renderView(props: { isLoggedIn: boolean; activeClientId: string | null; sessionRestoreNotice?: ReactNode }) {
    await act(async () => {
      root.render(createElement(AppView, props));
      await vi.dynamicImportSettled();
    });
  }

  it("renders LoginPage when logged out", async () => {
    await renderView({ isLoggedIn: false, activeClientId: null });
    expect(container.querySelector('[data-testid="login-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="main-page"]')).toBeNull();
  });

  it("renders LoginPage when logged in without an active client", async () => {
    await renderView({ isLoggedIn: true, activeClientId: null });
    expect(container.querySelector('[data-testid="login-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="main-page"]')).toBeNull();
  });

  it("renders MainPage with sessionRestoreNotice when logged in with an active client", async () => {
    await renderView({
      isLoggedIn: true,
      activeClientId: "alice",
      sessionRestoreNotice: createElement("span", null, "Restore notice"),
    });
    const main = container.querySelector('[data-testid="main-page"]');
    expect(main).not.toBeNull();
    expect(main?.textContent).toContain("Restore notice");
    expect(container.querySelector('[data-testid="login-page"]')).toBeNull();
  });

  it("switches between LoginPage and MainPage and remounts MainPage on activeClientId change", async () => {
    await renderView({ isLoggedIn: false, activeClientId: null });
    expect(container.querySelector('[data-testid="login-page"]')).not.toBeNull();

    await renderView({ isLoggedIn: true, activeClientId: "alice" });
    expect(container.querySelector('[data-testid="main-page"]')).not.toBeNull();
    expect(lifecycle.mainMountCount).toBe(1);
    expect(lifecycle.mainUnmountCount).toBe(0);

    await renderView({ isLoggedIn: true, activeClientId: "bob" });
    expect(container.querySelector('[data-testid="main-page"]')).not.toBeNull();
    expect(lifecycle.mainMountCount).toBe(2);
    expect(lifecycle.mainUnmountCount).toBe(1);

    await renderView({ isLoggedIn: false, activeClientId: null });
    expect(container.querySelector('[data-testid="login-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="main-page"]')).toBeNull();
    expect(lifecycle.mainUnmountCount).toBe(2);
  });
});
