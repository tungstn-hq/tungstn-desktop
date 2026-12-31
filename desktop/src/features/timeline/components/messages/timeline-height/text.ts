import { layout, prepare, type PreparedText } from "@chenglou/pretext";
import type { TimelineEventData } from "@/core/types";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import { isRtcNotificationVideoCall } from "../rtc-notification";
import { isCustomEmojiShortcodeOnlyText } from "../../../rich-text/custom-emoji-html";
import { getEmojiOnlyHtmlCount, getEmojiOnlyTextCount, LARGE_EMOJI_MAX_COUNT } from "../../../rich-text/emoji";
import {
  getTimelineLayoutMetrics,
  type TimelineLayoutMetrics,
} from "../../../timeline-layout-metrics";
import {
  DEFAULT_FONT_FAMILY,
  FALLBACK_MEDIA_ASPECT_RATIO,
  MAX_MEDIA_HEIGHT,
  MAX_MEDIA_WIDTH,
  MIN_CONTENT_WIDTH,
  PREPARED_CACHE_MAX,
  roundWidthBucket,
} from "./model";

const preparedCache = new Map<string, PreparedText>();

function getComputedFontFamily(): string {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return DEFAULT_FONT_FAMILY;
  }
  return getComputedStyle(document.body).fontFamily || DEFAULT_FONT_FAMILY;
}

function preparedCacheKey(font: string, whiteSpace: "normal" | "pre-wrap", text: string): string {
  return `${font}|${whiteSpace}|${text}`;
}

function isLargeEmojiCount(count: number | null): boolean {
  return count !== null && count <= LARGE_EMOJI_MAX_COUNT;
}

function customEmojiShortcodeOnlyTextCount(value: string): number | null {
  if (!isCustomEmojiShortcodeOnlyText(value)) return null;
  return value.match(/:[A-Za-z0-9_+\-]+:/g)?.length ?? null;
}

export function isLargeEmojiMessageContent(body: string, formattedBody: string | null | undefined): boolean {
  if (isLargeEmojiCount(getEmojiOnlyTextCount(body))) return true;
  if (isLargeEmojiCount(customEmojiShortcodeOnlyTextCount(body))) return true;
  return formattedBody ? isLargeEmojiCount(getEmojiOnlyHtmlCount(formattedBody)) : false;
}

function getPreparedText(
  text: string,
  fontSizePx: number,
  whiteSpace: "normal" | "pre-wrap",
): PreparedText {
  const font = `${fontSizePx}px ${getComputedFontFamily()}`;
  const key = preparedCacheKey(font, whiteSpace, text);
  const cached = preparedCache.get(key);
  if (cached) return cached;

  const prepared = prepare(text, font, whiteSpace === "pre-wrap" ? { whiteSpace } : undefined);
  preparedCache.set(key, prepared);
  if (preparedCache.size > PREPARED_CACHE_MAX) {
    const oldestKey = preparedCache.keys().next().value;
    if (oldestKey) preparedCache.delete(oldestKey);
  }
  return prepared;
}

function estimateFallbackTextHeight(text: string, contentWidth: number, lineHeight: number): number {
  const averageGlyphWidth = Math.max(5, lineHeight * 0.45);
  const charsPerLine = Math.max(1, Math.floor(roundWidthBucket(contentWidth) / averageGlyphWidth));
  const logicalLines = text.split(/\r?\n/);
  const lineCount = logicalLines.reduce((total, line) => (
    total + Math.max(1, Math.ceil(line.length / charsPerLine))
  ), 0);
  return Math.max(lineHeight, lineCount * lineHeight);
}

export function estimatePreparedTextHeight(
  text: string,
  fontSizePx: number,
  whiteSpace: "normal" | "pre-wrap",
  contentWidth: number,
  lineHeight: number,
): number {
  try {
    const prepared = getPreparedText(text, fontSizePx, whiteSpace);
    return layout(prepared, roundWidthBucket(contentWidth), lineHeight).height;
  } catch {
    return estimateFallbackTextHeight(text, contentWidth, lineHeight);
  }
}

export function estimateTextBlockHeight(
  text: string,
  contentWidth: number,
  whiteSpace: "normal" | "pre-wrap",
  emojiOnlyOverride?: boolean,
  metrics: TimelineLayoutMetrics = getTimelineLayoutMetrics(),
): number {
  const emojiOnly = emojiOnlyOverride ?? isLargeEmojiCount(getEmojiOnlyTextCount(text));
  const fontSize = emojiOnly ? metrics.bigEmojiFontSizePx : metrics.defaultTextFontSizePx;
  const lineHeight = emojiOnly ? metrics.bigEmojiLineHeightPx : metrics.defaultTextLineHeightPx;
  return estimatePreparedTextHeight(text, fontSize, whiteSpace, contentWidth, lineHeight);
}

export function getContentPreview(content: TimelineEventData["content"]): string {
  switch (content.type) {
    case "Text":
    case "Notice":
    case "Emote":
      return content.body;
    case "Image":
      return "Image";
    case "Video":
      return "Video";
    case "File":
      return content.body;
    case "Audio":
      return "Audio";
    case "Location":
      return content.body;
    case "Sticker":
      return "Sticker";
    case "RtcNotification":
      return content.declined_by_user_ids.length > 0
        ? "Call declined"
        : isRtcNotificationVideoCall(content)
          ? "Video call"
          : "Voice call";
    case "RtcDecline":
      return "Call declined";
    case "State":
      return content.description;
    case "Redacted":
      return "deleted";
    case "Encrypted":
      return "Encrypted message";
    default:
      return "Unsupported event";
  }
}

export function estimateReactionRows(
  reactions: TimelineEventData["reactions"],
  contentWidth: number,
): number {
  if (reactions.length === 0) return 0;

  let rowCount = 1;
  let currentRowWidth = 0;

  for (const reaction of reactions) {
    const rawKeyLength = reaction.key.length;
    const keyWidth = isMxcUrl(reaction.key)
      ? 16
      : Math.min(contentWidth, rawKeyLength * 10);
    const pillWidth = Math.min(
      contentWidth,
      Math.max(40, 22 + keyWidth + String(reaction.count).length * 8),
    );
    if (currentRowWidth > 0 && currentRowWidth + 4 + pillWidth > contentWidth) {
      rowCount += 1;
      currentRowWidth = pillWidth;
      continue;
    }
    currentRowWidth += currentRowWidth === 0 ? pillWidth : pillWidth + 4;
  }

  return rowCount;
}

export function estimateMediaHeight(
  width: number | null,
  height: number | null,
  contentWidth: number,
): number {
  const boundedWidth = Math.min(contentWidth, width ?? MAX_MEDIA_WIDTH, MAX_MEDIA_WIDTH);
  if (!width || !height || width <= 0 || height <= 0) {
    return Math.min(MAX_MEDIA_HEIGHT, Math.round(boundedWidth / FALLBACK_MEDIA_ASPECT_RATIO));
  }

  const aspect = width / height;
  let renderWidth = boundedWidth;
  let renderHeight = Math.round(renderWidth / aspect);
  if (renderHeight > MAX_MEDIA_HEIGHT) {
    renderHeight = MAX_MEDIA_HEIGHT;
    renderWidth = Math.round(renderHeight * aspect);
  }
  return Math.max(1, renderHeight);
}

export function estimateFileChipHeight(
  body: string,
  metaText: string | null,
  contentWidth: number,
  metrics: TimelineLayoutMetrics = getTimelineLayoutMetrics(),
): number {
  const inlineWidth = Math.max(MIN_CONTENT_WIDTH, contentWidth - 24);
  const labelHeight = estimateTextBlockHeight(body, inlineWidth, "normal", undefined, metrics);
  const metaHeight = metaText
    ? estimatePreparedTextHeight(
      metaText,
      metrics.fileMetaFontSizePx,
      "normal",
      inlineWidth,
      metrics.fileMetaLineHeightPx,
    )
    : 0;
  return Math.max(metrics.fileChipVerticalPx, labelHeight + metaHeight + 12);
}
