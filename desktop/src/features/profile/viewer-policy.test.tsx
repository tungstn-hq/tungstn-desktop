// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUsernameViewerPolicy } from "./viewer-policy";

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: vi.fn().mockResolvedValue(true),
}));

function stubCanvas2d() {
  const fills: string[] = [];
  const ctx = {
    globalAlpha: 1,
    _fillStyle: "#000000",
    set fillStyle(val: string) {
      this._fillStyle = val;
      fills.push(val);
    },
    get fillStyle() {
      return this._fillStyle;
    },
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    getImageData: vi.fn(() => {
      const s = ctx._fillStyle;
      const hash = [...s].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) & 0xffffff, 17);
      return {
        data: new Uint8ClampedArray([(hash >> 16) & 255, (hash >> 8) & 255, hash & 255, 255]),
      };
    }),
  };
  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  return { spy, fills };
}

describe("viewer-policy theme preset observation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let restoreCanvas: (() => void) | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    const docRoot = document.documentElement;
    docRoot.style.setProperty("--app-color-background", "oklch(0.145 0 0)");
    docRoot.style.setProperty("--app-color-card", "oklch(0.17 0.005 285)");
    docRoot.style.setProperty("--app-color-popover", "oklch(0.17 0.005 285)");
    docRoot.style.setProperty("--app-color-primary", "oklch(0.65 0.18 260)");
    docRoot.style.setProperty("--app-color-accent", "oklch(0.25 0.01 285)");
    docRoot.style.setProperty("--app-color-warning", "oklch(0.7 0.15 85)");
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    restoreCanvas?.();
    restoreCanvas = null;
    document.documentElement.removeAttribute("data-theme-preset");
    document.documentElement.removeAttribute("style");
  });

  it("recomputes surface contrast backgrounds when data-theme-preset changes and uses --app-color-primary", async () => {
    const { spy, fills } = stubCanvas2d();
    restoreCanvas = () => spy.mockRestore();

    let latestHighlight: readonly string[] = [];
    let latestFooter: readonly string[] = [];
    let latestMember: readonly string[] = [];
    function Probe() {
      const policy = useUsernameViewerPolicy();
      latestHighlight = policy.backgrounds["timeline-highlight"];
      latestFooter = policy.backgrounds.footer;
      latestMember = policy.backgrounds.member;
      return null;
    }

    await act(async () => {
      root.render(createElement(Probe));
      await Promise.resolve();
    });

    expect(fills).toContain("oklch(0.65 0.18 260)");
    expect(latestFooter).toHaveLength(1);
    expect(latestFooter[0]).not.toBe(latestMember[0]);
    const initialHighlight = [...latestHighlight];
    expect(initialHighlight.length).toBeGreaterThan(0);

    document.documentElement.style.setProperty("--app-color-primary", "oklch(0.72 0.14 210)");
    await act(async () => {
      document.documentElement.dataset.themePreset = "glacier";
      await Promise.resolve();
    });

    expect(fills).toContain("oklch(0.72 0.14 210)");
    expect(latestHighlight).not.toEqual(initialHighlight);
  });
});
