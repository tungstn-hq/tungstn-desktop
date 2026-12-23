import { describe, expect, it } from "vitest";
import { luminance, readablePaint, readableUsernameColors, readableUsernameGradient } from "./username-colors";

describe("readable username colors", () => {
  it("changes only failing stops and never changes the input palette", () => {
    const original = Object.freeze(["#BAADE1", "#F472B6", "#001EFF"]);
    const backgrounds = ["#0A0A0A", "#151518"];
    const result = readableUsernameColors(original, backgrounds)!;
    expect(result.slice(0, 2)).toEqual(original.slice(0, 2));
    expect(luminance(result[2]!)).toBeGreaterThan(luminance(original[2]!));
    expect(readablePaint(result, backgrounds)).toBe(true);
    expect(original).toEqual(["#BAADE1", "#F472B6", "#001EFF"]);
  });

  it("darkens light colors on light surfaces while retaining already-readable dark colors", () => {
    const result = readableUsernameColors(["#BAADE1", "#F472B6", "#001EFF"], ["#FFFFFF", "#F4F4F4"])!;
    expect(result[2]).toBe("#001EFF");
    expect(luminance(result[0]!)).toBeLessThan(luminance("#BAADE1"));
    expect(readablePaint(result, ["#FFFFFF", "#F4F4F4"])).toBe(true);
  });

  it("keeps passing palettes exact, including a palette between two backgrounds", () => {
    expect(readableUsernameColors(["#AAAAAA", "#FFFFFF"], ["#000000"])).toEqual(["#AAAAAA", "#FFFFFF"]);
    expect(readableUsernameColors(["#767676"], ["#000000", "#FFFFFF"])).toEqual(["#767676"]);
  });

  it("keeps all stops on the same luminance side even when endpoints pass separately", () => {
    const result = readableUsernameColors(["#000000", "#FFFFFF"], ["#767676"])!;
    expect(readablePaint(result, ["#767676"])).toBe(true);
    expect(result[0] === "#000000" && result[1] === "#FFFFFF").toBe(false);
  });

  it("validates quantized output for dark, light, and highlighted surfaces", () => {
    const samples = ["#000000", "#FFFFFF", "#001EFF", "#4000FF", "#F472B6", "#00FF00", "#FF0000", "#777777", "#767676", "#FFFF00"];
    const surfaces = [["#0A0A0A", "#151518"], ["#211C10", "#2B230F"], ["#0A0A0A", "#26416E"], ["#FFFFFF", "#F4F4F4"], ["#767676"], ["#777777"]];
    for (const backgrounds of surfaces) for (const color of samples) {
      const result = readableUsernameColors([color, "#F472B6"], backgrounds);
      expect(result, `${color} against ${backgrounds}`).not.toBeNull();
      expect(result!.every((value) => /^#[0-9A-F]{6}$/.test(value))).toBe(true);
      expect(readablePaint(result!, backgrounds)).toBe(true);
    }
  });

  it("falls back for unknown backgrounds or surfaces with no common readable tint/shade", () => {
    expect(readableUsernameColors(["#FF0000"], [])).toBeNull();
    expect(readableUsernameColors(["#FF0000"], ["transparent"])).toBeNull();
    expect(readableUsernameColors(["red; --app-color-background: black"], ["#000000"])).toBeNull();
    expect(readableUsernameColors(["#FF0000"], ["#000000", "#FFFFFF"])).toBeNull();
  });

  it("keeps complementary gradient transitions colorful and readable on dark and light surfaces", () => {
    const original = Object.freeze(["#C8F31D", "#B026FF", "#D4FF3F"]);
    const dark = readableUsernameGradient(original, ["#101012"], false)!;
    // Every displayed stop, including the transition midpoints, remains vivid.
    for (const color of dark.colors) {
      const channels = [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16));
      expect(Math.max(...channels) - Math.min(...channels)).toBeGreaterThan(100);
    }
    expect(dark.colors[0]).toBe(original[0]);
    expect(dark.colors.at(-1)).toBe(original.at(-1));
    expect(readablePaint(dark.colors, ["#101012"])).toBe(true);
    for (const backgrounds of [["#FFFFFF", "#F4F4F4"], ["#211C10", "#2B230F"], ["#0A0A0A", "#26416E"]]) {
      const result = readableUsernameGradient(original, backgrounds, true)!;
      expect(readablePaint(result.colors, backgrounds)).toBe(true);
      expect(result.colors[0]).toBe(result.colors.at(-1));
    }
    expect(original).toEqual(["#C8F31D", "#B026FF", "#D4FF3F"]);
  });

  it("keeps neutral gradients neutral, closes their loop, and rejects invalid gradients", () => {
    expect(readableUsernameGradient(["#AAAAAA", "#FFFFFF"], ["#000000"], true)?.colors).toEqual(["#AAAAAA", "#FFFFFF", "#AAAAAA"]);
    expect(readableUsernameGradient(["#FFFFFF", "red"], ["#000000"], false)).toBeNull();
    expect(readableUsernameGradient(["#FFFFFF", "#FF0000"], [], false)).toBeNull();
  });
});
