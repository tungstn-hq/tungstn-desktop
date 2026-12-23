import type { TimelineEventData } from "@/core/types";
import type { ReplyPreviewEvent } from "@/features/timeline/model/reply-preview-event";
import type { TimelineLayoutMetrics } from "../../../timeline-layout-metrics";

export { getTimelineLayoutMetrics } from "../../../timeline-layout-metrics";
export type { TimelineLayoutMetrics } from "../../../timeline-layout-metrics";

export type TimelineRowHeightVariant = "default" | "url-preview" | "collapsed-image";

export interface TimelineRowHeightVariantOptions {
  collapseImagesByDefault?: boolean;
  estimator?: TimelineHeightEstimator;
  previewUrls?: boolean;
}

export interface EstimateTimelineRowHeightArgs {
  estimator?: TimelineHeightEstimator;
  event: TimelineEventData;
  showSender: boolean;
  contentWidth: number;
  repliedToEvent: ReplyPreviewEvent | null;
  collapseImagesByDefault?: boolean;
}

export interface TimelineContentHeightContext {
  collapseImagesByDefault: boolean;
  contentWidth: number;
  metrics: TimelineLayoutMetrics;
}

export interface TimelineHeightEstimator {
  estimateContentHeight(
    event: TimelineEventData,
    context: TimelineContentHeightContext,
  ): number | null;
  getVariant(
    event: TimelineEventData,
    options: TimelineRowHeightVariantOptions,
  ): TimelineRowHeightVariant;
}

export const WIDTH_BUCKET_PX = 8;
export const MIN_CONTENT_WIDTH = 160;
export const PREPARED_CACHE_MAX = 4_000;
export const DEFAULT_FONT_FAMILY = 'ui-sans-serif, system-ui, sans-serif';

export const ROW_HORIZONTAL_CHROME_PX = 80;
export const MAX_MEDIA_WIDTH = 400;
export const MAX_MEDIA_HEIGHT = 360;
export const FALLBACK_MEDIA_ASPECT_RATIO = 16 / 9;

export function roundWidthBucket(width: number): number {
  return Math.max(MIN_CONTENT_WIDTH, Math.round(width / WIDTH_BUCKET_PX) * WIDTH_BUCKET_PX);
}

export function getTimelineRowContentWidth(viewportWidth: number): number {
  return Math.max(MIN_CONTENT_WIDTH, viewportWidth - ROW_HORIZONTAL_CHROME_PX);
}

export function getTimelineWidthBucket(contentWidth: number): number {
  return roundWidthBucket(contentWidth);
}
