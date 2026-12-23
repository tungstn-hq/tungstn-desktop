import i18next from "i18next";
import type { TimelineEventData } from "@/core/types";
import {
  extractFirstSupportedOEmbedUrl,
  extractFirstSupportedOEmbedUrlFromFormattedHtml,
  formattedBodyLooksLikePlainText,
} from "../../../renderers/url-preview-utils";
import { encryptedMessageCopy } from "../encrypted-message-copy";
import { isRtcNotificationCallActive, isRtcNotificationVideoCall } from "../rtc-notification";
import {
  type TimelineContentHeightContext,
  type TimelineHeightEstimator,
  type TimelineRowHeightVariant,
  type TimelineRowHeightVariantOptions,
} from "./model";
import {
  estimateFileChipHeight,
  estimateMediaHeight,
  estimatePreparedTextHeight,
  estimateTextBlockHeight,
  isLargeEmojiMessageContent,
} from "./text";

type TimelineContent = TimelineEventData["content"];
type TimelineContentType = TimelineContent["type"];
type TimelineEventWithContent<T extends TimelineContentType> = TimelineEventData & {
  content: Extract<TimelineContent, { type: T }>;
};

export interface TimelineContentHeightEstimator {
  readonly contentType: TimelineContentType;
  estimateContentHeight(
    event: TimelineEventData,
    context: TimelineContentHeightContext,
  ): number | null;
  getVariant?(
    event: TimelineEventData,
    options: TimelineRowHeightVariantOptions,
  ): TimelineRowHeightVariant | null;
}

abstract class TimelineContentHeightEstimatorBase<T extends TimelineContentType>
implements TimelineContentHeightEstimator {
  abstract readonly contentType: T;

  estimateContentHeight(
    event: TimelineEventData,
    context: TimelineContentHeightContext,
  ): number | null {
    if (event.content.type !== this.contentType) return null;
    return this.estimateTypedContentHeight(event as TimelineEventWithContent<T>, context);
  }

  getVariant(
    event: TimelineEventData,
    options: TimelineRowHeightVariantOptions,
  ): TimelineRowHeightVariant | null {
    if (event.content.type !== this.contentType) return null;
    return this.getTypedVariant(event as TimelineEventWithContent<T>, options);
  }

  protected abstract estimateTypedContentHeight(
    event: TimelineEventWithContent<T>,
    context: TimelineContentHeightContext,
  ): number | null;

  protected getTypedVariant(
    _event: TimelineEventWithContent<T>,
    _options: TimelineRowHeightVariantOptions,
  ): TimelineRowHeightVariant | null {
    return null;
  }
}

export class TextTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Text"> {
  readonly contentType = "Text";

  protected override getTypedVariant(
    event: TimelineEventWithContent<"Text">,
    options: TimelineRowHeightVariantOptions,
  ): TimelineRowHeightVariant | null {
    if (options.previewUrls !== true) return null;
    const formattedBody = event.content.formatted_body;
    const hasUsableFormattedBody = event.content.format === "org.matrix.custom.html"
      && Boolean(formattedBody)
      && !formattedBodyLooksLikePlainText(event.content.body, formattedBody);
    if (hasUsableFormattedBody) {
      return extractFirstSupportedOEmbedUrlFromFormattedHtml(formattedBody ?? "")
        ? "url-preview"
        : null;
    }
    return extractFirstSupportedOEmbedUrl(event.content.body) ? "url-preview" : null;
  }

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Text">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return estimateTextBlockHeight(
      event.content.body,
      contentWidth,
      "pre-wrap",
      isLargeEmojiMessageContent(event.content.body, event.content.formatted_body),
      metrics,
    );
  }
}

export class NoticeTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Notice"> {
  readonly contentType = "Notice";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Notice">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return estimateTextBlockHeight(
      event.content.body,
      contentWidth,
      "pre-wrap",
      isLargeEmojiMessageContent(event.content.body, event.content.formatted_body),
      metrics,
    );
  }
}

export class EmoteTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Emote"> {
  readonly contentType = "Emote";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Emote">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return estimateTextBlockHeight(
      `${event.sender_name || event.sender_id} ${event.content.body}`,
      contentWidth,
      "normal",
      undefined,
      metrics,
    );
  }
}

export class ImageTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Image"> {
  readonly contentType = "Image";

  protected override getTypedVariant(
    event: TimelineEventWithContent<"Image">,
    options: TimelineRowHeightVariantOptions,
  ): TimelineRowHeightVariant | null {
    return event.content.url && options.collapseImagesByDefault === true
      ? "collapsed-image"
      : null;
  }

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Image">,
    { collapseImagesByDefault, contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    if (!event.content.url) {
      return estimateTextBlockHeight(event.content.body, contentWidth, "normal", undefined, metrics);
    }

    return metrics.contentTopPaddingPx + (
      collapseImagesByDefault
        ? metrics.collapsedImageChipHeightPx
        : estimateMediaHeight(event.content.width, event.content.height, contentWidth)
    );
  }
}

export class VideoTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Video"> {
  readonly contentType = "Video";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Video">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return event.content.url
      ? metrics.contentTopPaddingPx + estimateMediaHeight(event.content.width, event.content.height, contentWidth)
      : estimateTextBlockHeight(event.content.body, contentWidth, "normal", undefined, metrics);
  }
}

export class FileTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"File"> {
  readonly contentType = "File";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"File">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return metrics.contentTopPaddingPx + estimateFileChipHeight(
      event.content.body,
      event.content.size != null ? `${event.content.size}` : event.content.mime_type,
      contentWidth,
      metrics,
    );
  }
}

export class AudioTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Audio"> {
  readonly contentType = "Audio";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Audio">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return metrics.contentTopPaddingPx
      + estimatePreparedTextHeight(
        event.content.body,
        metrics.fileMetaFontSizePx,
        "normal",
        contentWidth,
        metrics.fileMetaLineHeightPx,
      )
      + metrics.audioControlHeightPx;
  }
}

export class LocationTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Location"> {
  readonly contentType = "Location";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Location">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return metrics.contentTopPaddingPx + estimateFileChipHeight(
      event.content.body || event.content.geo_uri,
      event.content.geo_uri,
      contentWidth,
      metrics,
    );
  }
}

export class StickerTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Sticker"> {
  readonly contentType = "Sticker";

  protected estimateTypedContentHeight(
    _event: TimelineEventWithContent<"Sticker">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return Math.min(metrics.stickerSizePx, contentWidth);
  }
}

export class StateTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"State"> {
  readonly contentType = "State";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"State">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return Math.max(
      metrics.simpleTextFallbackMinHeightPx,
      estimateTextBlockHeight(event.content.description, contentWidth, "normal", undefined, metrics),
    );
  }
}

export class RtcNotificationTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"RtcNotification"> {
  readonly contentType = "RtcNotification";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"RtcNotification">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    let label: string;
    if (event.content.declined_by_user_ids.length > 0) {
      label = "Call declined";
    } else {
      const base = isRtcNotificationVideoCall(event.content) ? "Video call" : "Voice call";
      if (isRtcNotificationCallActive(event.content)) {
        const suffix = event.content.active_call?.is_joined ? "In call" : "Ongoing";
        label = `${base} · ${suffix}`;
      } else {
        label = base;
      }
    }
    return Math.max(
      metrics.simpleTextFallbackMinHeightPx,
      estimateTextBlockHeight(
        label,
        contentWidth,
        "normal",
        undefined,
        metrics,
      ),
    );
  }
}

export class RtcDeclineTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"RtcDecline"> {
  readonly contentType = "RtcDecline";

  protected estimateTypedContentHeight(
    _event: TimelineEventWithContent<"RtcDecline">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return Math.max(
      metrics.simpleTextFallbackMinHeightPx,
      estimateTextBlockHeight("Call declined", contentWidth, "normal", undefined, metrics),
    );
  }
}

export class EncryptedTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Encrypted"> {
  readonly contentType = "Encrypted";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Encrypted">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    const copy = encryptedMessageCopy(event.content, i18next.t);
    const titleHeight = estimateTextBlockHeight(copy.title, contentWidth, "normal", undefined, metrics);
    const descriptionHeight = estimateTextBlockHeight(copy.description, contentWidth, "normal", undefined, metrics);
    const actionHeight = copy.actionLabel
      ? 4 + Math.max(32, 8 + estimateTextBlockHeight(copy.actionLabel, Math.max(1, contentWidth - 26), "normal", undefined, metrics))
      : 0;
    return Math.max(
      metrics.simpleTextFallbackMinHeightPx,
      titleHeight + 4 + descriptionHeight + actionHeight,
    );
  }
}

export class UnknownTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Unknown"> {
  readonly contentType = "Unknown";

  protected estimateTypedContentHeight(
    event: TimelineEventWithContent<"Unknown">,
    { contentWidth, metrics }: TimelineContentHeightContext,
  ): number {
    return Math.max(
      metrics.simpleTextFallbackMinHeightPx,
      estimateTextBlockHeight(`Unsupported event (${event.content.event_type})`, contentWidth, "normal", undefined, metrics),
    );
  }
}

export class RedactedTimelineContentHeightEstimator extends TimelineContentHeightEstimatorBase<"Redacted"> {
  readonly contentType = "Redacted";

  protected estimateTypedContentHeight(
    _event: TimelineEventWithContent<"Redacted">,
    { metrics }: TimelineContentHeightContext,
  ): number {
    return metrics.simpleTextFallbackMinHeightPx;
  }
}

export class DefaultTimelineHeightEstimator implements TimelineHeightEstimator {
  private readonly estimatorsByType = new Map<TimelineContentType, TimelineContentHeightEstimator>();

  constructor(estimators: readonly TimelineContentHeightEstimator[]) {
    for (const estimator of estimators) {
      this.estimatorsByType.set(estimator.contentType, estimator);
    }
  }

  getVariant(
    event: TimelineEventData,
    options: TimelineRowHeightVariantOptions,
  ): TimelineRowHeightVariant {
    return this.estimatorsByType.get(event.content.type)?.getVariant?.(event, options) ?? "default";
  }

  estimateContentHeight(
    event: TimelineEventData,
    context: TimelineContentHeightContext,
  ): number | null {
    return this.estimatorsByType.get(event.content.type)?.estimateContentHeight(event, context) ?? null;
  }
}

export function createDefaultTimelineContentHeightEstimators(): TimelineContentHeightEstimator[] {
  return [
    new AudioTimelineContentHeightEstimator(),
    new EmoteTimelineContentHeightEstimator(),
    new EncryptedTimelineContentHeightEstimator(),
    new FileTimelineContentHeightEstimator(),
    new ImageTimelineContentHeightEstimator(),
    new LocationTimelineContentHeightEstimator(),
    new NoticeTimelineContentHeightEstimator(),
    new RedactedTimelineContentHeightEstimator(),
    new RtcDeclineTimelineContentHeightEstimator(),
    new RtcNotificationTimelineContentHeightEstimator(),
    new StateTimelineContentHeightEstimator(),
    new StickerTimelineContentHeightEstimator(),
    new TextTimelineContentHeightEstimator(),
    new UnknownTimelineContentHeightEstimator(),
    new VideoTimelineContentHeightEstimator(),
  ];
}

export function createDefaultTimelineHeightEstimator(
  estimators: readonly TimelineContentHeightEstimator[] = createDefaultTimelineContentHeightEstimators(),
): TimelineHeightEstimator {
  return new DefaultTimelineHeightEstimator(estimators);
}
