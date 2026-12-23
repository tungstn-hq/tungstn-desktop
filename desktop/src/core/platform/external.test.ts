// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeExternalUrl, openExternalUrl, registerExternalLinkClicks } from "./external";

describe("external platform service", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "electronAPI");
  });

  it("forwards allowed URLs to Electron", () => {
    const openExternal = vi.fn();
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { openExternal },
    });

    expect(openExternalUrl("https://example.com/path")).toBe(true);
    expect(openExternal).toHaveBeenCalledWith("https://example.com/path");
  });

  it("forwards noreferrer links through the document's authenticated Electron bridge", () => {
    const openExternal = vi.fn();
    Object.defineProperty(window, "electronAPI", { configurable: true, value: { openExternal } });
    registerExternalLinkClicks();
    const link = document.createElement("a");
    link.target = "_blank";
    link.rel = "noreferrer";
    link.href = "https://example.org/approve";
    document.body.appendChild(link);
    try {
      const activation = new MouseEvent("click", { bubbles: true, cancelable: true });
      link.dispatchEvent(activation);
      expect(activation.defaultPrevented).toBe(true);
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(link.href);
    } finally { link.remove(); }
  });

  it("rejects unsafe external URL protocols", () => {
    const openExternal = vi.fn();
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { openExternal },
    });

    expect(normalizeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(openExternalUrl("javascript:alert(1)")).toBe(false);
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("falls back to browser window opening outside Electron", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    expect(openExternalUrl("mailto:hello@example.com")).toBe(true);
    expect(open).toHaveBeenCalledWith(
      "mailto:hello@example.com",
      "_blank",
      "noopener,noreferrer",
    );
  });
});
