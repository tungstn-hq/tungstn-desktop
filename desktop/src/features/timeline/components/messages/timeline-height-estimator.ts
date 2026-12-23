import type { TimelineEventData } from "@/core/types";
import {
  getTimelineLayoutMetrics,
  type EstimateTimelineRowHeightArgs,
  type TimelineRowHeightVariantOptions,
  type TimelineRowHeightVariant,
} from "./timeline-height/model";
import {
  estimatePreparedTextHeight,
  estimateReactionRows,
  getContentPreview,
} from "./timeline-height/text";
import {
  createDefaultTimelineHeightEstimator,
} from "./timeline-height/content-height-estimators";

const defaultTimelineHeightEstimator = createDefaultTimelineHeightEstimator();

export type {
  EstimateTimelineRowHeightArgs,
  TimelineHeightEstimator,
  TimelineRowHeightVariant,
  TimelineRowHeightVariantOptions,
} from "./timeline-height/model";
export { getTimelineRowContentWidth, getTimelineWidthBucket } from "./timeline-height/model";
export {
  getMeasuredTimelineRowHeight,
  getRecentTimelineSkeletonHeightProfile,
  setMeasuredTimelineRowHeight,
} from "./timeline-height/cache";
export {
  createDefaultTimelineContentHeightEstimators,
  createDefaultTimelineHeightEstimator,
  DefaultTimelineHeightEstimator,
  type TimelineContentHeightEstimator,
} from "./timeline-height/content-height-estimators";

export function getTimelineRowHeightVariant(
  event: TimelineEventData,
  options: TimelineRowHeightVariantOptions = {},
): TimelineRowHeightVariant {
  const estimator = options.estimator ?? defaultTimelineHeightEstimator;
  return estimator.getVariant(event, options);
}

export function estimateTimelineRowHeight({
  estimator = defaultTimelineHeightEstimator,
  event,
  showSender,
  contentWidth,
  repliedToEvent,
  collapseImagesByDefault = false,
}: EstimateTimelineRowHeightArgs): number | null {
  const metrics = getTimelineLayoutMetrics();
  const contentHeight = estimator.estimateContentHeight(event, {
    collapseImagesByDefault,
    contentWidth,
    metrics,
  });
  if (contentHeight === null) return null;

  const rowTop = showSender ? metrics.rowTopWithSenderPx : metrics.rowTopGroupedPx;
  const headerHeight = showSender ? metrics.rowHeaderHeightPx : 0;
  let replyPreviewHeight = 0;
  if (event.reply_to_event_id) {
    const previewText = repliedToEvent
      ? `@${repliedToEvent.sender_name || repliedToEvent.sender_id} ${getContentPreview(repliedToEvent.content)}`
      : "Reply";
    const previewTextHeight = estimatePreparedTextHeight(
      previewText,
      metrics.replyFontSizePx,
      "normal",
      contentWidth - 22,
      metrics.replyLineHeightPx,
    );
    replyPreviewHeight = Math.max(metrics.rowReplyPreviewHeightPx, previewTextHeight + 4);
  }
  const editedHeight = event.is_edited ? metrics.rowEditedHeightPx : 0;
  const reactionRows = estimateReactionRows(event.reactions, contentWidth);
  const reactionHeight = reactionRows > 0 ? reactionRows * metrics.rowReactionRowHeightPx : 0;
  return rowTop
    + headerHeight
    + replyPreviewHeight
    + contentHeight
    + editedHeight
    + reactionHeight;
}
