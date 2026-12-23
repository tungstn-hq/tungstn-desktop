export interface TimelineLayoutMetrics {
  audioControlHeightPx: number;
  bigEmojiFontSizePx: number;
  bigEmojiLineHeightPx: number;
  collapsedImageChipHeightPx: number;
  contentTopPaddingPx: number;
  defaultTextFontSizePx: number;
  defaultTextLineHeightPx: number;
  fileChipVerticalPx: number;
  fileMetaFontSizePx: number;
  fileMetaLineHeightPx: number;
  replyFontSizePx: number;
  replyLineHeightPx: number;
  rowEditedHeightPx: number;
  rowHeaderHeightPx: number;
  rowReactionRowHeightPx: number;
  rowReplyPreviewHeightPx: number;
  rowTopGroupedPx: number;
  rowTopWithSenderPx: number;
  simpleTextFallbackMinHeightPx: number;
  stickerSizePx: number;
}

const FALLBACK_ROOT_FONT_SIZE_PX = 16;
const TAILWIND_BORDER_WIDTH_PX = 1;

const FALLBACK_THEME_VALUES = {
  leadingRelaxed: "1.625",
  spacing: "0.25rem",
  textEmojiLg: "2.375rem",
  textSm: "0.875rem",
  textSmLineHeight: "calc(1.25 / 0.875)",
  textXs: "0.75rem",
  textXsLineHeight: "calc(1 / 0.75)",
} as const;

const THEME_VARIABLE_NAMES = {
  leadingRelaxed: "--leading-relaxed",
  spacing: "--spacing",
  textEmojiLg: "--text-emoji-lg",
  textSm: "--text-sm",
  textSmLineHeight: "--text-sm--line-height",
  textXs: "--text-xs",
  textXsLineHeight: "--text-xs--line-height",
} as const satisfies Record<keyof typeof FALLBACK_THEME_VALUES, string>;

type ThemeValueName = keyof typeof FALLBACK_THEME_VALUES;

let cachedMetrics: { key: string; value: TimelineLayoutMetrics } | null = null;

function getRootElement(): HTMLElement | null {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  return document.documentElement;
}

function getCacheKey(root: HTMLElement | null): string {
  if (!root) return "fallback";

  // Keep row estimation cheap: only recompute resolved CSS values when inline
  // scale/theme tokens change instead of calling getComputedStyle per row.
  return [
    root.style.fontSize,
    root.style.getPropertyValue("--app-scale"),
    root.style.getPropertyValue("zoom"),
    ...Object.values(THEME_VARIABLE_NAMES).map((name) => root.style.getPropertyValue(name)),
  ].join("|");
}

function readThemeValue(
  style: CSSStyleDeclaration | null,
  name: ThemeValueName,
): string {
  return style?.getPropertyValue(THEME_VARIABLE_NAMES[name]).trim()
    || FALLBACK_THEME_VALUES[name];
}

function parseCssLengthPx(value: string, rootFontSizePx: number): number | null {
  const trimmed = value.trim();
  if (trimmed === "0") return 0;

  const match = /^(-?(?:\d+|\d*\.\d+))(px|rem|em|%)$/.exec(trimmed);
  if (!match) return null;

  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(amount)) return null;

  switch (unit) {
    case "px":
      return amount;
    case "rem":
    case "em":
      return amount * rootFontSizePx;
    case "%":
      return rootFontSizePx * amount / 100;
    default:
      return null;
  }
}

function parseCssRatio(value: string): number | null {
  const trimmed = value.trim();
  if (/^-?(?:\d+|\d*\.\d+)$/.test(trimmed)) {
    const ratio = Number(trimmed);
    return Number.isFinite(ratio) ? ratio : null;
  }

  const calcRatio = /^calc\(\s*(-?(?:\d+|\d*\.\d+))\s*\/\s*(-?(?:\d+|\d*\.\d+))\s*\)$/.exec(trimmed);
  if (!calcRatio) return null;

  const numerator = Number(calcRatio[1]);
  const denominator = Number(calcRatio[2]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return null;
  }
  return numerator / denominator;
}

function resolveLengthPx(
  style: CSSStyleDeclaration | null,
  name: ThemeValueName,
  rootFontSizePx: number,
): number {
  return parseCssLengthPx(readThemeValue(style, name), rootFontSizePx)
    ?? parseCssLengthPx(FALLBACK_THEME_VALUES[name], rootFontSizePx)
    ?? 0;
}

function resolveRatio(
  style: CSSStyleDeclaration | null,
  name: ThemeValueName,
): number {
  return parseCssRatio(readThemeValue(style, name))
    ?? parseCssRatio(FALLBACK_THEME_VALUES[name])
    ?? 1;
}

function resolveLineHeightPx(
  style: CSSStyleDeclaration | null,
  name: ThemeValueName,
  fontSizePx: number,
  rootFontSizePx: number,
): number {
  const value = readThemeValue(style, name);
  return parseCssLengthPx(value, rootFontSizePx)
    ?? (parseCssRatio(value) ?? parseCssRatio(FALLBACK_THEME_VALUES[name]) ?? 1) * fontSizePx;
}

function createTimelineLayoutMetrics(style: CSSStyleDeclaration | null): TimelineLayoutMetrics {
  const rootFontSizePx = parseCssLengthPx(style?.fontSize ?? "", FALLBACK_ROOT_FONT_SIZE_PX)
    ?? FALLBACK_ROOT_FONT_SIZE_PX;
  const spacingUnitPx = resolveLengthPx(style, "spacing", rootFontSizePx);
  const spacing = (units: number) => units * spacingUnitPx;

  const textXsFontSizePx = resolveLengthPx(style, "textXs", rootFontSizePx);
  const textSmFontSizePx = resolveLengthPx(style, "textSm", rootFontSizePx);
  const textSmLineHeightPx = resolveLineHeightPx(style, "textSmLineHeight", textSmFontSizePx, rootFontSizePx);
  const textEmojiLgFontSizePx = resolveLengthPx(style, "textEmojiLg", rootFontSizePx);
  const leadingRelaxed = resolveRatio(style, "leadingRelaxed");

  const rowVerticalPaddingPx = spacing(2);
  const leading4Px = spacing(4);
  const halfStepSpacingPx = spacing(0.5);

  return {
    audioControlHeightPx: spacing(9) + spacing(4) + TAILWIND_BORDER_WIDTH_PX * 2,
    bigEmojiFontSizePx: textEmojiLgFontSizePx,
    bigEmojiLineHeightPx: spacing(12),
    collapsedImageChipHeightPx: spacing(11) + TAILWIND_BORDER_WIDTH_PX * 2,
    contentTopPaddingPx: spacing(1),
    defaultTextFontSizePx: textSmFontSizePx,
    defaultTextLineHeightPx: textSmFontSizePx * leadingRelaxed,
    fileChipVerticalPx: textSmLineHeightPx + spacing(4),
    fileMetaFontSizePx: textXsFontSizePx,
    fileMetaLineHeightPx: leading4Px,
    replyFontSizePx: textXsFontSizePx,
    replyLineHeightPx: leading4Px,
    rowEditedHeightPx: leading4Px,
    rowHeaderHeightPx: textSmLineHeightPx + halfStepSpacingPx,
    rowReactionRowHeightPx: spacing(6) + halfStepSpacingPx,
    rowReplyPreviewHeightPx: leading4Px + spacing(1),
    rowTopGroupedPx: rowVerticalPaddingPx + halfStepSpacingPx,
    rowTopWithSenderPx: spacing(2) + rowVerticalPaddingPx,
    simpleTextFallbackMinHeightPx: textSmFontSizePx * leadingRelaxed,
    stickerSizePx: spacing(32),
  };
}

export function getTimelineLayoutMetrics(): TimelineLayoutMetrics {
  const root = getRootElement();
  const key = getCacheKey(root);
  if (cachedMetrics?.key === key) return cachedMetrics.value;

  const style = root ? window.getComputedStyle(root) : null;
  const value = createTimelineLayoutMetrics(style);
  cachedMetrics = { key, value };
  return value;
}

export function resetTimelineLayoutMetricsCache(): void {
  cachedMetrics = null;
}
