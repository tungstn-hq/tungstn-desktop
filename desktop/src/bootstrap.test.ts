// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const startup = vi.hoisted(() => ({
  importError: null as unknown,
  startRenderer: vi.fn(),
  rendererFatal: vi.fn(),
}));

vi.mock("./main", () => ({
  get startRenderer() {
    if (startup.importError) throw startup.importError;
    return startup.startRenderer;
  },
}));

vi.mock("./core/platform/electron-api", () => ({
  getElectronApi: () => ({ rendererFatal: startup.rendererFatal }),
}));

const moduleLoadError = new TypeError(
  "Failed to fetch dynamically imported module: http://localhost:5173/src/main.tsx",
);

async function loadDocument(): Promise<void> {
  vi.resetModules();
  document.body.innerHTML = '<div id="root"></div>';
  await import("./bootstrap");
  await vi.dynamicImportSettled();
}

describe("renderer bootstrap recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("DEV", true);
    window.sessionStorage.clear();
    startup.importError = moduleLoadError;
    startup.startRenderer.mockReset().mockResolvedValue(undefined);
    startup.rendererFatal.mockReset();
    vi.spyOn(window.location, "reload").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    window.sessionStorage.clear();
    document.body.replaceChildren();
    document.body.removeAttribute("style");
    document.documentElement.removeAttribute("style");
  });

  it("reloads after a transient import failure and resets the budget after recovery", async () => {
    await loadDocument();

    expect(startup.rendererFatal).not.toHaveBeenCalled();
    expect(document.querySelector("[data-renderer-startup-error]")).toBeNull();
    await vi.advanceTimersByTimeAsync(999);
    expect(window.location.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(window.location.reload).toHaveBeenCalledTimes(1);

    startup.importError = null;
    await loadDocument();
    expect(startup.startRenderer).toHaveBeenCalledTimes(1);
    expect(startup.rendererFatal).not.toHaveBeenCalled();

    // A later wake failure gets a fresh retry budget after a successful startup.
    startup.importError = moduleLoadError;
    await loadDocument();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(window.location.reload).toHaveBeenCalledTimes(2);
  });

  it("stops after three reloads across documents and keeps manual retry available", async () => {
    for (const [index, delayMs] of [1_000, 2_000, 4_000].entries()) {
      await loadDocument();
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(window.location.reload).toHaveBeenCalledTimes(index);
      await vi.advanceTimersByTimeAsync(1);
      expect(window.location.reload).toHaveBeenCalledTimes(index + 1);
      expect(startup.rendererFatal).not.toHaveBeenCalled();
    }

    await loadDocument();
    expect(startup.rendererFatal).toHaveBeenCalledWith(expect.objectContaining({
      name: "TypeError",
      message: moduleLoadError.message,
      source: "bootstrap",
    }));
    expect(document.querySelector("[data-renderer-startup-error]")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(window.location.reload).toHaveBeenCalledTimes(3);

    document.querySelector("button")?.click();
    expect(window.location.reload).toHaveBeenCalledTimes(4);
    await loadDocument();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(window.location.reload).toHaveBeenCalledTimes(5);
    expect(startup.rendererFatal).toHaveBeenCalledTimes(1);
  });

  it.each([
    new SyntaxError("Unexpected token"),
    new TypeError("Cannot read properties of undefined"),
    new Error("Failed to fetch"),
  ])("reports application errors immediately: %s", async (error) => {
    startup.importError = null;
    startup.startRenderer.mockRejectedValue(error);
    await loadDocument();

    expect(startup.rendererFatal).toHaveBeenCalledWith(expect.objectContaining({
      message: error.message,
    }));
    expect(document.querySelector("[data-renderer-startup-error]")).not.toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it("reports packaged app import failures without automatic reloads", async () => {
    vi.stubEnv("DEV", false);
    await loadDocument();

    expect(startup.rendererFatal).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it.each(["getItem", "setItem"] as const)(
    "falls back to the error screen when storage %s fails",
    async (method) => {
      vi.spyOn(window.sessionStorage, method).mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      await loadDocument();

      expect(startup.rendererFatal).toHaveBeenCalledTimes(1);
      expect(document.querySelector("[data-renderer-startup-error]")).not.toBeNull();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(window.location.reload).not.toHaveBeenCalled();
    },
  );
});
