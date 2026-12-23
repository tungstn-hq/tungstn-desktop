// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoadingScreen } from "./loading-screen";

describe("LoadingScreen", () => {
  it("renders the app name", () => {
    const markup = renderToStaticMarkup(
      createElement(LoadingScreen, { isExiting: false, onExited: vi.fn() }),
    );
    expect(markup).toContain("Tungstn");
  });

  it("does not apply the exit class when isExiting is false", () => {
    const markup = renderToStaticMarkup(
      createElement(LoadingScreen, { isExiting: false, onExited: vi.fn() }),
    );
    expect(markup).not.toContain("app-loading-exit");
  });

  it("applies the exit class when isExiting is true", () => {
    const markup = renderToStaticMarkup(
      createElement(LoadingScreen, { isExiting: true, onExited: vi.fn() }),
    );
    expect(markup).toContain("app-loading-exit");
  });

  describe("onExited callback", () => {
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
    });

    it("calls onExited when the animationend event fires during exit", async () => {
      const onExited = vi.fn();

      await act(async () => {
        root.render(createElement(LoadingScreen, { isExiting: true, onExited }));
      });

      const overlay = container.firstElementChild as HTMLElement;
      await act(async () => {
        overlay.dispatchEvent(new Event("animationend", { bubbles: true }));
      });

      expect(onExited).toHaveBeenCalledOnce();
    });

    it("does not attach an animationend handler when not exiting", async () => {
      const onExited = vi.fn();

      await act(async () => {
        root.render(createElement(LoadingScreen, { isExiting: false, onExited }));
      });

      const overlay = container.firstElementChild as HTMLElement;
      await act(async () => {
        overlay.dispatchEvent(new Event("animationend", { bubbles: true }));
      });

      expect(onExited).not.toHaveBeenCalled();
    });
  });
});
