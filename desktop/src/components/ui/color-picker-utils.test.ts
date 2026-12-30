import { describe, expect, it } from "vitest";
import {
  DEFAULT_COLOR_PRESETS,
  ROLE_QUICK_COLOR_PRESETS,
  contrastInkForHex,
  hexToHsv,
  hsvToHex,
  normalizeHexColor,
} from "./color-picker";
import {
  computeHsvFromSurfacePoint,
  reconcileHsvWithExternalHex,
  stepHueHsv,
  stepSvHsv,
} from "./color-picker-utils";

describe("color-picker utilities & presets", () => {
  it("exports the 8 OKLCH role quick presets and 16 unique default presets", () => {
    expect(ROLE_QUICK_COLOR_PRESETS).toEqual([
      { hex: "#E5484D", label: "Crimson" },
      { hex: "#F76B15", label: "Tangerine" },
      { hex: "#E5A000", label: "Amber" },
      { hex: "#30A46C", label: "Emerald" },
      { hex: "#12A594", label: "Teal" },
      { hex: "#3B82F6", label: "Sky" },
      { hex: "#8B5CF6", label: "Violet" },
      { hex: "#E93D82", label: "Rose" },
    ]);

    expect(DEFAULT_COLOR_PRESETS).toHaveLength(16);
    expect(DEFAULT_COLOR_PRESETS.slice(0, 8)).toEqual(ROLE_QUICK_COLOR_PRESETS);
    const hexes = DEFAULT_COLOR_PRESETS.map((preset) => preset.hex);
    expect(new Set(hexes).size).toBe(16);
    for (const preset of DEFAULT_COLOR_PRESETS) {
      expect(normalizeHexColor(preset.hex)).toBe(preset.hex);
    }
  });

  it("normalizes hex colors with whitespace, missing #, and 3-digit shorthand", () => {
    expect(normalizeHexColor("#30a46c")).toBe("#30A46C");
    expect(normalizeHexColor("  30a46c  ")).toBe("#30A46C");
    expect(normalizeHexColor("#f0a")).toBe("#FF00AA");
    expect(normalizeHexColor(" f0a ")).toBe("#FF00AA");
    expect(normalizeHexColor("#0F0")).toBe("#00FF00");
    expect(normalizeHexColor("")).toBeNull();
    expect(normalizeHexColor("   ")).toBeNull();
    expect(normalizeHexColor("##30a46c")).toBeNull();
    expect(normalizeHexColor("#12")).toBeNull();
    expect(normalizeHexColor("#1234")).toBeNull();
    expect(normalizeHexColor("#12345")).toBeNull();
    expect(normalizeHexColor("#1234567")).toBeNull();
    expect(normalizeHexColor("#12345678")).toBeNull();
    expect(normalizeHexColor("#GGGGGG")).toBeNull();
    expect(normalizeHexColor("red")).toBeNull();
  });

  it("converts between hex and HSV accurately across primaries, corners, and presets", () => {
    expect(hexToHsv("#FF0000")).toEqual({ h: 0, s: 100, v: 100 });
    expect(hexToHsv("#00FF00")).toEqual({ h: 120, s: 100, v: 100 });
    expect(hexToHsv("#0000FF")).toEqual({ h: 240, s: 100, v: 100 });
    expect(hexToHsv("#FFFF00")).toEqual({ h: 60, s: 100, v: 100 });
    expect(hexToHsv("#00FFFF")).toEqual({ h: 180, s: 100, v: 100 });
    expect(hexToHsv("#FF00FF")).toEqual({ h: 300, s: 100, v: 100 });
    expect(hexToHsv("#000000")).toEqual({ h: 0, s: 0, v: 0 });
    expect(hexToHsv("#FFFFFF")).toEqual({ h: 0, s: 0, v: 100 });
    expect(hexToHsv("#f0a")).toEqual(hexToHsv("#FF00AA"));
    expect(hexToHsv("invalid")).toEqual({ h: 0, s: 0, v: 0 });

    expect(hsvToHex(0, 100, 100)).toBe("#FF0000");
    expect(hsvToHex(360, 100, 100)).toBe("#FF0000");
    expect(hsvToHex(-60, 100, 100)).toBe("#FF00FF");
    expect(hsvToHex(120, 100, 100)).toBe("#00FF00");
    expect(hsvToHex(240, 100, 100)).toBe("#0000FF");
    expect(hsvToHex(180, 0, 100)).toBe("#FFFFFF");
    expect(hsvToHex(180, 100, 0)).toBe("#000000");
    expect(hsvToHex(0, 150, 150)).toBe("#FF0000");
    expect(hsvToHex(Number.NaN, Number.NaN, Number.NaN)).toBe("#000000");

    for (const preset of DEFAULT_COLOR_PRESETS) {
      const hsv = hexToHsv(preset.hex);
      expect(hsvToHex(hsv.h, hsv.s, hsv.v)).toBe(preset.hex);
    }
  });

  it("picks high-contrast ink and handles HSV reconciliation, clamping, and keyboard stepping", () => {
    expect(contrastInkForHex("#000000")).toBe("#FFFFFF");
    expect(contrastInkForHex("#FFFFFF")).toBe("#111111");
    expect(contrastInkForHex("#E5A000")).toBe("#111111");
    expect(contrastInkForHex("#2563EB")).toBe("#FFFFFF");
    expect(contrastInkForHex("not-hex")).toBe("#FFFFFF");

    // Achromatic targets preserve prior hue instead of snapping to 0°
    expect(reconcileHsvWithExternalHex({ h: 180, s: 80, v: 60 }, "#FFFFFF")).toEqual({
      h: 180,
      s: 0,
      v: 100,
    });
    expect(reconcileHsvWithExternalHex({ h: 210, s: 50, v: 50 }, "#000000")).toEqual({
      h: 210,
      s: 0,
      v: 0,
    });

    const svPoint = computeHsvFromSurfacePoint(
      "sv",
      { h: 120, s: 10, v: 10 },
      { left: 10, top: 20, width: 200, height: 100 },
      110,
      70,
    );
    expect(svPoint).toEqual({ h: 120, s: 50, v: 50 });

    const huePoint = computeHsvFromSurfacePoint(
      "hue",
      { h: 0, s: 50, v: 50 },
      { left: 0, top: 0, width: 360, height: 14 },
      400,
      7,
    );
    expect(huePoint).toEqual({ h: 360, s: 50, v: 50 });

    expect(stepSvHsv({ h: 0, s: 50, v: 50 }, "ArrowRight", false)).toEqual({ h: 0, s: 52, v: 50 });
    expect(stepSvHsv({ h: 0, s: 50, v: 50 }, "ArrowUp", true)).toEqual({ h: 0, s: 50, v: 60 });
    expect(stepSvHsv({ h: 0, s: 50, v: 50 }, "Enter", false)).toBeNull();

    expect(stepHueHsv({ h: 10, s: 50, v: 50 }, "ArrowRight", true)).toEqual({ h: 25, s: 50, v: 50 });
    expect(stepHueHsv({ h: 10, s: 50, v: 50 }, "End", false)).toEqual({ h: 360, s: 50, v: 50 });
    expect(stepHueHsv({ h: 10, s: 50, v: 50 }, "Home", false)).toEqual({ h: 0, s: 50, v: 50 });
    expect(stepHueHsv({ h: 10, s: 50, v: 50 }, "Tab", false)).toBeNull();
  });
});
