// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import loginShaderHtml from "../../../public/login-shader.html?raw";
import { applyResolvedThemeToDocument, resolveTheme } from "@/features/theming";
import { LoginHeader, LoginShell } from "@/features/auth/components/login-shell";
import {
  buildLoginShaderFallbackBackground,
  buildLoginShaderSrc,
  LoginShaderBackground,
  mapDesktopPresetToShaderPreset,
} from "./login-shader-background";

function applyTheme(polarity: "dark" | "light", presetId: string) {
  const resolved = resolveTheme({
    presetId,
    polarity,
    useSystemColors: false,
    useExternalThemeFile: false,
    customColors: {},
  });
  applyResolvedThemeToDocument(resolved, document.documentElement);
}

describe("login-shader-background helpers", () => {
  it("maps desktop theme presets to allowlisted Prism Aquarium LUT presets", () => {
    expect(mapDesktopPresetToShaderPreset(undefined)).toBe("tungstn");
    expect(mapDesktopPresetToShaderPreset("default")).toBe("tungstn");
    expect(mapDesktopPresetToShaderPreset("system")).toBe("tungstn");
    expect(mapDesktopPresetToShaderPreset("glacier")).toBe("glacier");
    expect(mapDesktopPresetToShaderPreset("moss")).toBe("moss");
    expect(mapDesktopPresetToShaderPreset("ember")).toBe("ember");
    expect(mapDesktopPresetToShaderPreset("amethyst")).toBe("amethyst");
    expect(mapDesktopPresetToShaderPreset("sakura")).toBe("sakura");
    expect(mapDesktopPresetToShaderPreset("oled")).toBe("oled");
    expect(mapDesktopPresetToShaderPreset("__proto__")).toBe("tungstn");
    expect(mapDesktopPresetToShaderPreset("../../../etc/passwd")).toBe("tungstn");
  });

  it("builds hash-only login-shader URLs compatible with app-protocol and window-navigation", () => {
    expect(buildLoginShaderSrc("dark", "tungstn")).toBe("./login-shader.html#theme=dark&preset=tungstn");
    expect(buildLoginShaderSrc("light", "glacier")).toBe("./login-shader.html#theme=light&preset=glacier");
    expect(buildLoginShaderSrc("dark", "oled")).not.toContain("?");
  });

  it("produces distinct dark and light zero-flash CSS fallback gradients", () => {
    const darkBg = buildLoginShaderFallbackBackground("dark", "tungstn");
    const lightBg = buildLoginShaderFallbackBackground("light", "tungstn");
    expect(darkBg.backgroundColor).toBe("#051126");
    expect(lightBg.backgroundColor).toBe("#EDF8FF");
    expect(darkBg.backgroundImage).toContain("#051126");
    expect(lightBg.backgroundImage).toContain("#EDF8FF");
  });
});

describe("LoginShaderBackground component", () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalMatchMedia: typeof window.matchMedia;
  let originalRaf: typeof window.requestAnimationFrame;
  let originalCancelRaf: typeof window.cancelAnimationFrame;
  let originalDisableIframeLoading: boolean | undefined;
  let originalHandleDisabledAsSuccess: boolean | undefined;

  beforeEach(() => {
    originalMatchMedia = window.matchMedia;
    originalRaf = window.requestAnimationFrame;
    originalCancelRaf = window.cancelAnimationFrame;

    const happyDom = (window as unknown as {
      happyDOM?: {
        settings?: {
          disableIframePageLoading?: boolean;
          handleDisabledFileLoadingAsSuccess?: boolean;
        };
      };
    }).happyDOM;
    if (happyDom?.settings) {
      originalDisableIframeLoading = happyDom.settings.disableIframePageLoading;
      originalHandleDisabledAsSuccess = happyDom.settings.handleDisabledFileLoadingAsSuccess;
      happyDom.settings.disableIframePageLoading = true;
      happyDom.settings.handleDisabledFileLoadingAsSuccess = true;
    }

    // Default to standard motion (not reduced)
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    applyTheme("dark", "default");
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.stubGlobal("matchMedia", originalMatchMedia);
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
    const happyDom = (window as unknown as {
      happyDOM?: {
        settings?: {
          disableIframePageLoading?: boolean;
          handleDisabledFileLoadingAsSuccess?: boolean;
        };
      };
    }).happyDOM;
    if (happyDom?.settings) {
      if (originalDisableIframeLoading !== undefined) {
        happyDom.settings.disableIframePageLoading = originalDisableIframeLoading;
      }
      if (originalHandleDisabledAsSuccess !== undefined) {
        happyDom.settings.handleDisabledFileLoadingAsSuccess = originalHandleDisabledAsSuccess;
      }
    }
    applyTheme("dark", "default");
  });

  function attachMockPostMessage(iframe: HTMLIFrameElement) {
    const postMessage = vi.fn();
    Object.defineProperty(iframe, "contentWindow", {
      configurable: true,
      value: { postMessage },
    });
    return postMessage;
  }

  it("renders a sandboxed non-interactive iframe initialized to the active polarity and preset", async () => {
    applyTheme("light", "glacier");

    await act(async () => {
      root.render(<LoginShaderBackground />);
    });

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe!.getAttribute("src")).toBe("./login-shader.html#theme=light&preset=glacier");
    expect(iframe!.getAttribute("aria-hidden")).toBe("true");
    expect(iframe!.tabIndex).toBe(-1);
    expect(iframe!.className).toContain("pointer-events-none");

    const wrapper = container.firstElementChild as HTMLDivElement;
    expect(wrapper.style.backgroundColor.toLowerCase()).toMatch(/^(#f0f9ff|rgb\(240,\s*249,\s*255\))$/);
  });

  it("syncs polarity and preset updates via postMessage without reloading the iframe", async () => {
    await act(async () => {
      root.render(<LoginShaderBackground />);
    });

    const iframe = container.querySelector("iframe")!;
    const initialSrc = iframe.getAttribute("src");
    expect(initialSrc).toBe("./login-shader.html#theme=dark&preset=tungstn");
    const postMessage = attachMockPostMessage(iframe);

    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
    });
    expect(postMessage).toHaveBeenLastCalledWith(
      { type: "tungstn:shader-config", theme: "dark", preset: "tungstn", immediate: true },
      "*",
    );

    // Toggle dark -> light while on /login
    await act(async () => {
      applyTheme("light", "default");
    });
    expect(postMessage).toHaveBeenLastCalledWith(
      { type: "tungstn:shader-config", theme: "light", preset: "tungstn", immediate: false },
      "*",
    );
    expect(iframe.getAttribute("src")).toBe(initialSrc);

    // Switch preset within light mode (MutationObserver picks up data-theme-preset)
    await act(async () => {
      applyTheme("light", "amethyst");
      await Promise.resolve();
    });
    expect(postMessage).toHaveBeenLastCalledWith(
      { type: "tungstn:shader-config", theme: "light", preset: "amethyst", immediate: false },
      "*",
    );
    expect(iframe.getAttribute("src")).toBe(initialSrc);
  });

  it("forwards mouse pointer parallax and deactivates on pointerleave, while ignoring touch and reduced motion", async () => {
    const rafQueue: FrameRequestCallback[] = [];
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    window.cancelAnimationFrame = vi.fn();

    await act(async () => {
      root.render(<LoginShaderBackground />);
    });

    const wrapper = container.firstElementChild as HTMLDivElement;
    vi.spyOn(wrapper, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 500,
      right: 1000,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const iframe = container.querySelector("iframe")!;
    const postMessage = attachMockPostMessage(iframe);

    // Mouse move is queued and flushed on RAF
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 250, clientY: 125, pointerType: "mouse" }));
      while (rafQueue.length > 0) rafQueue.shift()!(16);
    });
    expect(postMessage).toHaveBeenCalledWith(
      { type: "tungstn:shader-pointer", x: 0.25, y: 0.25, active: true },
      "*",
    );

    postMessage.mockClear();

    // Touch move is ignored
    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 500, clientY: 250, pointerType: "touch" }));
      while (rafQueue.length > 0) rafQueue.shift()!(32);
    });
    expect(postMessage).not.toHaveBeenCalled();

    // Pointer leave deactivates loupe tracking
    await act(async () => {
      document.documentElement.dispatchEvent(new Event("pointerleave"));
    });
    expect(postMessage).toHaveBeenCalledWith(
      { type: "tungstn:shader-pointer", active: false },
      "*",
    );
  });

  it("forwards window blur and focus state so unfocused throttling cannot downgrade shader resolution", async () => {
    await act(async () => {
      root.render(<LoginShaderBackground />);
    });

    const iframe = container.querySelector("iframe")!;
    const postMessage = attachMockPostMessage(iframe);

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(postMessage).toHaveBeenCalledWith({ type: "tungstn:shader-pointer", active: false }, "*");
    expect(postMessage).toHaveBeenCalledWith({ type: "tungstn:shader-window-focus", focused: false }, "*");

    postMessage.mockClear();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(postMessage).toHaveBeenCalledWith({ type: "tungstn:shader-window-focus", focused: true }, "*");

    // Initially unfocused window posts focused: false on load before config.
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      postMessage.mockClear();
      await act(async () => {
        iframe.dispatchEvent(new Event("load"));
      });
      expect(postMessage).toHaveBeenNthCalledWith(1, { type: "tungstn:shader-window-focus", focused: false }, "*");
      expect(postMessage).toHaveBeenLastCalledWith(
        { type: "tungstn:shader-config", theme: "dark", preset: "tungstn", immediate: true },
        "*",
      );
    } finally {
      hasFocusSpy.mockRestore();
    }
  });

  it("suppresses pointer parallax forwarding when prefers-reduced-motion is active", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    await act(async () => {
      root.render(<LoginShaderBackground />);
    });

    const iframe = container.querySelector("iframe")!;
    const postMessage = attachMockPostMessage(iframe);

    await act(async () => {
      window.dispatchEvent(new PointerEvent("pointermove", { clientX: 400, clientY: 200, pointerType: "mouse" }));
    });
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("renders LoginShell with the Prism Aquarium background, wordmark header, and frosted card container", async () => {
    await act(async () => {
      root.render(
        <LoginShell>
          <LoginHeader subtitle="Sign in with your provider" />
          <p>Sign in form</p>
        </LoginShell>,
      );
    });

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts");
    const heading = container.querySelector("h1");
    expect(heading).not.toBeNull();
    expect(heading!.textContent).toContain("Tungstn");
    const wordmarkSvg = heading!.querySelector('svg[viewBox="0 0 457.82 56"]');
    expect(wordmarkSvg).not.toBeNull();
    expect(container.textContent).toContain("Sign in form");
  });
});

describe("public/login-shader.html Prism Aquarium contract", () => {
  const html = loginShaderHtml;

  it("preserves strict CSP and stays 100% self-contained with zero external or data: fetches", () => {
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">`,
    );
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/data:/i);
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/\bfetch\s*\(/);
  });

  it("embeds the authentic website Prism Aquarium WebGL2 shader, Bayer defaults, and Tungstn palettes", () => {
    expect(html).toContain("#version 300 es");
    expect(html).toContain("sampleBayer");
    expect(html).toContain("evalHexCrystalAA");
    expect(html).toContain("evalAquariumBackdrop");
    expect(html).toContain("quantizePalette8");
    expect(html).toContain("BAYER_MODE_8X8 = 3");
    expect(html).toContain("DEFAULT_DITHER_MIX = 0.65");
    expect(html).toContain("DEFAULT_PIXEL_SCALE = 2.0");
    // Authentic Tungstn dark and light LUT stops from tungstn-web/src/data/presets.ts
    expect(html).toContain("'#051126'");
    expect(html).toContain("'#38E4FF'");
    expect(html).toContain("'#27E8A7'");
    expect(html).toContain("'#EDF8FF'");
    expect(html).toContain("'#10C98F'");
  });

  it("handles reduced motion, visibility pausing, WebGL context loss, parent-only postMessage, and clean fallback", () => {
    expect(html).toContain("prefers-reduced-motion: reduce");
    expect(html).toContain("visibilitychange");
    expect(html).toContain("document.hidden");
    expect(html).toContain("webglcontextlost");
    expect(html).toContain("webglcontextrestored");
    expect(html).toContain("event.source !== window.parent");
    expect(html).not.toContain("WebGL not supported");
  });

  it("contains syntactically valid inline JavaScript", () => {
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    expect(() => new Function(match![1]!)).not.toThrow();
  });
});

interface MockShaderHarnessOptions {
  width?: number;
  height?: number;
  dpr?: number;
  reducedMotion?: boolean;
}

function createLoginShaderRuntimeHarness(options: MockShaderHarnessOptions = {}) {
  const match = loginShaderHtml.match(/<script>([\s\S]*?)<\/script>/);
  if (!match?.[1]) throw new Error("Missing inline script in login-shader.html");

  let nowMs = 1000;
  let cssWidth = options.width ?? 1000;
  let cssHeight = options.height ?? 500;
  let devicePixelRatio = options.dpr ?? 2;
  const reducedMotion = options.reducedMotion ?? false;
  let drawCalls = 0;
  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  const windowListeners = new Map<string, Set<(event?: unknown) => void>>();
  const docListeners = new Map<string, Set<(event?: unknown) => void>>();
  const canvasListeners = new Map<string, Set<(event?: unknown) => void>>();
  const uniforms = new Map<string, unknown>();
  const dprQueries = new Set<{
    targetDpr: number;
    matches: boolean;
    listeners: Set<() => void>;
  }>();

  const addListener = (map: Map<string, Set<(event?: unknown) => void>>, type: string, fn: (event?: unknown) => void) => {
    let set = map.get(type);
    if (!set) {
      set = new Set();
      map.set(type, set);
    }
    set.add(fn);
  };
  const removeListener = (map: Map<string, Set<(event?: unknown) => void>>, type: string, fn: (event?: unknown) => void) => {
    map.get(type)?.delete(fn);
  };
  const dispatch = (map: Map<string, Set<(event?: unknown) => void>>, type: string, event?: unknown) => {
    for (const fn of [...(map.get(type) ?? [])]) {
      fn(event);
    }
  };

  const mockGl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TRIANGLES: 0x0004,
    DEPTH_TEST: 0x0b71,
    BLEND: 0x0be2,
    disable: () => undefined,
    createShader: () => ({}),
    shaderSource: () => undefined,
    compileShader: () => undefined,
    getShaderParameter: () => true,
    deleteShader: () => undefined,
    createProgram: () => ({}),
    attachShader: () => undefined,
    linkProgram: () => undefined,
    getProgramParameter: () => true,
    deleteProgram: () => undefined,
    createVertexArray: () => ({}),
    bindVertexArray: () => undefined,
    deleteVertexArray: () => undefined,
    createBuffer: () => ({}),
    bindBuffer: () => undefined,
    bufferData: () => undefined,
    deleteBuffer: () => undefined,
    getAttribLocation: () => 0,
    enableVertexAttribArray: () => undefined,
    vertexAttribPointer: () => undefined,
    getUniformLocation: (_program: unknown, name: string) => ({ name }),
    useProgram: () => undefined,
    viewport: () => undefined,
    uniform1f: (loc: { name: string }, value: number) => uniforms.set(loc.name, value),
    uniform1i: (loc: { name: string }, value: number) => uniforms.set(loc.name, value),
    uniform2f: (loc: { name: string }, x: number, y: number) => uniforms.set(loc.name, [x, y]),
    uniform3fv: (loc: { name: string }, values: Float32Array) => uniforms.set(loc.name, Array.from(values)),
    drawArrays: () => {
      drawCalls += 1;
    },
  };

  const canvasClassList = new Set<string>(["is-hidden"]);
  const mockCanvas = {
    width: 0,
    height: 0,
    classList: {
      add: (cls: string) => canvasClassList.add(cls),
      remove: (cls: string) => canvasClassList.delete(cls),
    },
    getBoundingClientRect: () => ({ width: cssWidth, height: cssHeight }),
    getContext: (kind: string) => (kind === "webgl2" ? mockGl : null),
    addEventListener: (type: string, fn: (event?: unknown) => void) => addListener(canvasListeners, type, fn),
  };

  const mockFallback = { style: {} as Record<string, string> };
  const parentWindow = {};
  const mockWindow = {
    parent: parentWindow,
    location: { hash: "#theme=dark&preset=tungstn" },
    get innerWidth() {
      return cssWidth;
    },
    get innerHeight() {
      return cssHeight;
    },
    get devicePixelRatio() {
      return devicePixelRatio;
    },
    matchMedia: (query: string) => {
      if (query === "(prefers-reduced-motion: reduce)") {
        return {
          matches: reducedMotion,
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        };
      }
      const resMatch = query.match(/^\(resolution:\s*([0-9.]+)dppx\)$/);
      if (resMatch?.[1]) {
        const targetDpr = Number(resMatch[1]);
        const entry = {
          targetDpr,
          matches: Math.abs(devicePixelRatio - targetDpr) < 1e-6,
          listeners: new Set<() => void>(),
        };
        dprQueries.add(entry);
        return {
          get matches() {
            return entry.matches;
          },
          media: query,
          addEventListener: (_type: string, fn: () => void) => entry.listeners.add(fn),
          removeEventListener: (_type: string, fn: () => void) => {
            entry.listeners.delete(fn);
            if (entry.listeners.size === 0) dprQueries.delete(entry);
          },
        };
      }
      return {
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    addEventListener: (type: string, fn: (event?: unknown) => void) => addListener(windowListeners, type, fn),
    removeEventListener: (type: string, fn: (event?: unknown) => void) => removeListener(windowListeners, type, fn),
  };

  const mockDocument = {
    hidden: false,
    body: {
      style: {} as Record<string, string>,
    },
    documentElement: {
      dataset: {} as Record<string, string>,
      style: {} as Record<string, string>,
      setAttribute: vi.fn(),
      get clientWidth() {
        return cssWidth;
      },
      get clientHeight() {
        return cssHeight;
      },
    },
    getElementById: (id: string) => {
      if (id === "c") return mockCanvas;
      if (id === "fallback") return mockFallback;
      return null;
    },
    addEventListener: (type: string, fn: (event?: unknown) => void) => addListener(docListeners, type, fn),
  };

  const mockPerformance = { now: () => nowMs };

  class MockResizeObserver {
    observe() {}
    disconnect() {}
  }

  new Function("window", "document", "performance", "ResizeObserver", match[1])(
    mockWindow,
    mockDocument,
    mockPerformance,
    MockResizeObserver,
  );

  const stepFrame = (deltaMs: number) => {
    nowMs += deltaMs;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(nowMs);
    }
  };

  const stepFrames = (count: number, deltaMs: number) => {
    for (let i = 0; i < count; i += 1) {
      stepFrame(deltaMs);
    }
  };

  return {
    canvas: mockCanvas,
    uniforms,
    getDrawCalls: () => drawCalls,
    resetDrawCalls: () => {
      drawCalls = 0;
    },
    setDpr: (next: number, notifyMedia = false) => {
      devicePixelRatio = next;
      if (notifyMedia) {
        for (const entry of [...dprQueries]) {
          const nextMatches = Math.abs(devicePixelRatio - entry.targetDpr) < 1e-6;
          if (nextMatches !== entry.matches) {
            entry.matches = nextMatches;
            for (const fn of [...entry.listeners]) fn();
          }
        }
      }
    },
    setViewport: (w: number, h: number) => {
      cssWidth = w;
      cssHeight = h;
      dispatch(windowListeners, "resize", {});
    },
    postParentMessage: (data: unknown) => {
      dispatch(windowListeners, "message", { source: parentWindow, data });
    },
    triggerContextLostAndRestored: () => {
      dispatch(canvasListeners, "webglcontextlost", { preventDefault: vi.fn() });
      uniforms.clear();
      dispatch(canvasListeners, "webglcontextrestored", {});
    },
    stepFrame,
    stepFrames,
    teardown: () => {
      dispatch(windowListeners, "pagehide", {});
    },
  };
}

describe("public/login-shader.html native resolution and adaptive performance guard", () => {
  it("renders at full native DPR above 2.0 and tracks live DPR changes without capping to 2.0", () => {
    const harness = createLoginShaderRuntimeHarness({ width: 1000, height: 500, dpr: 3 });
    try {
      expect(harness.canvas.width).toBe(3000);
      expect(harness.canvas.height).toBe(1500);
      expect(harness.uniforms.get("uDpr")).toBe(3);

      harness.setDpr(1.5);
      harness.stepFrame(16);
      expect(harness.canvas.width).toBe(1500);
      expect(harness.canvas.height).toBe(750);
      expect(harness.uniforms.get("uDpr")).toBe(1.5);
    } finally {
      harness.teardown();
    }
  });

  it("stays at full native resolution during startup warmup, 30fps frames, brief hitches, and unfocused throttling", () => {
    const harness = createLoginShaderRuntimeHarness({ width: 1000, height: 500, dpr: 2 });
    try {
      // Slow startup frames during the 2.5s warmup must not downgrade resolution.
      harness.stepFrames(25, 90);
      expect(harness.canvas.width).toBe(2000);
      expect(harness.uniforms.get("uDpr")).toBe(2);

      // Finish warmup with normal frames, then verify 30fps (34ms) and 24fps (42ms) stay native.
      harness.stepFrames(30, 16);
      harness.stepFrames(80, 34);
      harness.stepFrames(80, 42);
      expect(harness.canvas.width).toBe(2000);

      // Brief poor-performance hitch (< 18 frames) followed by normal frame resets and stays native.
      harness.stepFrames(12, 75);
      harness.stepFrame(16);
      harness.stepFrames(12, 75);
      expect(harness.canvas.width).toBe(2000);

      // Unfocused window throttling must never downgrade resolution.
      harness.postParentMessage({ type: "tungstn:shader-window-focus", focused: false });
      harness.stepFrames(40, 100);
      expect(harness.canvas.width).toBe(2000);
      expect(harness.uniforms.get("uDpr")).toBe(2);
    } finally {
      harness.teardown();
    }
  });

  it("steps down only on sustained very poor performance without double-rendering, rescales pointer loupe, and recovers cleanly", () => {
    const harness = createLoginShaderRuntimeHarness({ width: 1000, height: 500, dpr: 2 });
    try {
      // Complete initial 2.5s warmup at smooth 60fps.
      harness.stepFrames(160, 16);
      expect(harness.canvas.width).toBe(2000);

      // Hover pointer at normalized (0.5, 0.5) so we can verify loupe rescaling across tier changes.
      harness.postParentMessage({ type: "tungstn:shader-pointer", x: 0.5, y: 0.5, active: true });
      harness.stepFrames(60, 16);
      const mouseBefore = harness.uniforms.get("uMouse") as [number, number];
      expect(Math.round(mouseBefore[0])).toBe(1000);
      expect(Math.round(mouseBefore[1])).toBe(500);

      // 17 slow frames at 90ms (1530ms) still below 18-frame threshold.
      harness.stepFrames(17, 90);
      expect(harness.canvas.width).toBe(2000);

      // 18th slow frame triggers tier 1 (0.75x) with a single draw (no double render).
      harness.resetDrawCalls();
      harness.stepFrame(90);
      expect(harness.getDrawCalls()).toBe(1);
      expect(harness.canvas.width).toBe(1500);
      expect(harness.canvas.height).toBe(750);
      expect(harness.uniforms.get("uDpr")).toBe(1.5);
      const mouseAfterStepDown = harness.uniforms.get("uMouse") as [number, number];
      expect(Math.round(mouseAfterStepDown[0])).toBe(750);
      expect(Math.round(mouseAfterStepDown[1])).toBe(375);

      // Sustained smooth frames (>= 4s and >= 120 frames after 2s cooldown) recover back to native 1.0x.
      harness.stepFrames(130, 16);
      expect(harness.canvas.width).toBe(1500);
      harness.stepFrames(260, 16);
      expect(harness.canvas.width).toBe(2000);
      expect(harness.uniforms.get("uDpr")).toBe(2);

      // Sustained poor performance after cooldown drops tier 0 -> tier 1 -> tier 2 (0.55x).
      harness.stepFrames(130, 16);
      harness.stepFrames(18, 90);
      expect(harness.canvas.width).toBe(1500);
      harness.stepFrames(30, 90);
      harness.stepFrames(18, 90);
      expect(harness.canvas.width).toBe(1100);
      expect(harness.uniforms.get("uDpr")).toBe(1.1);
    } finally {
      harness.teardown();
    }
  });

  it("reduces 1x displays cleanly down to 0.55x when performance is genuinely poor and caps oscillation retries", () => {
    const harness = createLoginShaderRuntimeHarness({ width: 1000, height: 500, dpr: 1 });
    try {
      expect(harness.canvas.width).toBe(1000);
      // Warmup
      harness.stepFrames(160, 16);

      // Step down to tier 1 (0.75x) -> recover (#1) -> step down -> recover (#2) -> step down -> stays at tier 1 (no infinite oscillation)
      harness.stepFrames(18, 90);
      expect(harness.canvas.width).toBe(750);

      harness.stepFrames(130, 16);
      harness.stepFrames(260, 16);
      expect(harness.canvas.width).toBe(1000);

      harness.stepFrames(130, 16);
      harness.stepFrames(18, 90);
      expect(harness.canvas.width).toBe(750);

      harness.stepFrames(130, 16);
      harness.stepFrames(260, 16);
      expect(harness.canvas.width).toBe(1000);

      harness.stepFrames(130, 16);
      harness.stepFrames(18, 90);
      expect(harness.canvas.width).toBe(750);

      // Third smooth stretch does not oscillate back up without a viewport/DPR change.
      harness.stepFrames(400, 16);
      expect(harness.canvas.width).toBe(750);

      // Further severe slowdown still steps down to tier 2 (0.55x = 550px on 1x display).
      harness.stepFrames(18, 90);
      expect(harness.canvas.width).toBe(550);
      expect(harness.uniforms.get("uDpr")).toBe(0.55);
    } finally {
      harness.teardown();
    }
  });

  it("decays poor frame counts during moderate frames, tracks raw DPR media queries under reduced motion, and restores mouse uniforms on context restore", () => {
    // 1) Partial 42..55ms recovery decays both poorDurationMs and poorFrameCount.
    const decayHarness = createLoginShaderRuntimeHarness({ width: 1000, height: 500, dpr: 2 });
    try {
      decayHarness.stepFrames(160, 16);
      decayHarness.stepFrames(17, 55);
      decayHarness.stepFrames(38, 48);
      decayHarness.stepFrame(1480);
      expect(decayHarness.canvas.width).toBe(2000);

      // Alternating 1x56ms + 2x48ms (~19.7 FPS) stays native indefinitely.
      for (let i = 0; i < 60; i += 1) {
        decayHarness.stepFrame(56);
        decayHarness.stepFrames(2, 48);
      }
      expect(decayHarness.canvas.width).toBe(2000);
    } finally {
      decayHarness.teardown();
    }

    // 2) matchMedia watches raw DPR even when clamped (>4x or <0.5x) under prefers-reduced-motion.
    const reducedHarness = createLoginShaderRuntimeHarness({
      width: 1000,
      height: 500,
      dpr: 5,
      reducedMotion: true,
    });
    try {
      expect(reducedHarness.canvas.width).toBe(4000);
      reducedHarness.setDpr(2, true);
      expect(reducedHarness.canvas.width).toBe(2000);
      expect(reducedHarness.uniforms.get("uDpr")).toBe(2);
    } finally {
      reducedHarness.teardown();
    }

    // 3) webglcontextrestored uploads active pointer uMouse and uMouseActive on the synchronous first draw.
    const restoreHarness = createLoginShaderRuntimeHarness({ width: 1000, height: 500, dpr: 2 });
    try {
      restoreHarness.postParentMessage({ type: "tungstn:shader-pointer", x: 0.25, y: 0.25, active: true });
      restoreHarness.stepFrames(60, 16);
      restoreHarness.triggerContextLostAndRestored();
      expect(restoreHarness.uniforms.has("uMouse")).toBe(true);
      expect(restoreHarness.uniforms.get("uMouseActive")).toBeGreaterThan(0.9);
    } finally {
      restoreHarness.teardown();
    }
  });
});
