// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from "vitest";
import {
  getTimelineLayoutMetrics,
  resetTimelineLayoutMetricsCache,
} from "./timeline-layout-metrics";

const TEST_THEME_VARIABLES = [
  "--leading-relaxed",
  "--spacing",
  "--text-emoji-lg",
  "--text-sm",
  "--text-sm--line-height",
  "--text-xs",
  "--text-xs--line-height",
] as const;

function clearInlineThemeValues() {
  const root = document.documentElement;
  root.style.fontSize = "";
  root.style.removeProperty("--app-scale");
  root.style.removeProperty("zoom");
  for (const variableName of TEST_THEME_VARIABLES) {
    root.style.removeProperty(variableName);
  }
}

describe("timeline-layout-metrics", () => {
  afterEach(() => {
    clearInlineThemeValues();
    resetTimelineLayoutMetricsCache();
  });

  it("uses Tailwind token fallbacks without loaded CSS variables", () => {
    clearInlineThemeValues();
    resetTimelineLayoutMetricsCache();

    const metrics = getTimelineLayoutMetrics();

    expect(metrics.defaultTextFontSizePx).toBe(14);
    expect(metrics.defaultTextLineHeightPx).toBe(22.75);
    expect(metrics.collapsedImageChipHeightPx).toBe(46);
    expect(metrics.rowTopWithSenderPx).toBe(16);
    expect(metrics.rowHeaderHeightPx).toBe(22);
  });

  it("resolves runtime Tailwind CSS variables and invalidates the cache", () => {
    const root = document.documentElement;
    root.style.fontSize = "20px";
    root.style.setProperty("--spacing", "0.5rem");
    root.style.setProperty("--text-sm", "1rem");
    root.style.setProperty("--text-sm--line-height", "calc(1.5 / 1)");
    root.style.setProperty("--text-xs", "0.5rem");
    root.style.setProperty("--text-xs--line-height", "calc(0.75 / 0.5)");
    root.style.setProperty("--text-emoji-lg", "3rem");
    root.style.setProperty("--leading-relaxed", "2");
    resetTimelineLayoutMetricsCache();

    const metrics = getTimelineLayoutMetrics();

    expect(metrics.defaultTextFontSizePx).toBe(20);
    expect(metrics.defaultTextLineHeightPx).toBe(40);
    expect(metrics.collapsedImageChipHeightPx).toBe(112);
    expect(metrics.rowHeaderHeightPx).toBe(35);

    root.style.setProperty("--spacing", "0.25rem");
    const updatedMetrics = getTimelineLayoutMetrics();

    expect(updatedMetrics.collapsedImageChipHeightPx).toBe(57);
  });
});
