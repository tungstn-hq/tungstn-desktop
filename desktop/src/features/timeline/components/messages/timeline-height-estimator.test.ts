import { describe, expect, it } from "vitest";
import type { TimelineEventData } from "@/core/types";
import {
  estimateTimelineRowHeight,
  getMeasuredTimelineRowHeight,
  getTimelineRowContentWidth,
  getTimelineRowHeightVariant,
  getTimelineWidthBucket,
  setMeasuredTimelineRowHeight,
  type TimelineHeightEstimator,
} from "./timeline-height-estimator";
import { estimateReactionRows } from "./timeline-height/text";

function textEvent({
  body = "hello",
  formattedBody = null,
  id = "$event",
  isEdited = false,
  reactions = [],
  replyToEventId = null,
}: {
  body?: string;
  formattedBody?: string | null;
  id?: string;
  isEdited?: boolean;
  reactions?: TimelineEventData["reactions"];
  replyToEventId?: string | null;
} = {}): TimelineEventData {
  return {
    timeline_item_id: id,
    event_or_transaction_id: id,
    remote_event_id: id,
    transaction_id: null,
    is_remote: true,
    local_send_state: null,
    sender_id: "@alice:example.com",
    sender_name: "Alice",
    sender_avatar_url: null,
    timestamp: 1,
    content: {
      type: "Text",
      body,
      formatted_body: formattedBody,
      format: formattedBody ? "org.matrix.custom.html" : null,
    },
    status: "Synced",
    is_edited: isEdited,
    reactions,
    reply_to_event_id: replyToEventId,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
    raw_json: null,
  };
}

function imageEvent({
  id = "$image",
  width = 320,
  height = 240,
}: {
  id?: string;
  width?: number | null;
  height?: number | null;
} = {}): TimelineEventData {
  return {
    timeline_item_id: id,
    event_or_transaction_id: id,
    remote_event_id: id,
    transaction_id: null,
    is_remote: true,
    local_send_state: null,
    sender_id: "@alice:example.com",
    sender_name: "Alice",
    sender_avatar_url: null,
    timestamp: 1,
	    content: {
	      type: "Image",
	      body: "photo.png",
	      filename: "photo.png",
	      caption: null,
	      formatted_caption: null,
	      url: "mxc://example/photo",
	      source_json: null,
      thumbnail_url: null,
      mime_type: "image/png",
      thumbnail_mime_type: null,
      is_animated: false,
      blurhash: null,
      width,
      height,
      size: 1234,
    },
    status: "Synced",
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
    raw_json: null,
  };
}

describe("timeline-height-estimator", () => {
  it("allows space for encrypted explanations and device setup at narrow widths", () => {
    const event: TimelineEventData = { ...textEvent(), content: {
      type: "Encrypted", reason: "short compatibility label", cause: "withheld_for_unverified_device",
    } };
    const estimate = (contentWidth: number) => estimateTimelineRowHeight({
      event, contentWidth, showSender: false, repliedToEvent: null,
    });
    expect(estimate(240)).toBeGreaterThan(estimate(800) ?? 0);
    expect(estimate(800)).toBeGreaterThan(60);
    setMeasuredTimelineRowHeight(event, 240, 180);
    const decrypted = { ...event, content: textEvent().content };
    expect(getMeasuredTimelineRowHeight(decrypted, 240)).toBeNull();
  });

  it("buckets content width for cache keys", () => {
    expect(getTimelineRowContentWidth(200)).toBe(160);
    expect(getTimelineRowContentWidth(500)).toBe(420);
    expect(getTimelineWidthBucket(163)).toBe(160);
    expect(getTimelineWidthBucket(165)).toBe(168);
  });

  it("uses the url-preview variant only for supported OEmbed URLs when previews are enabled", () => {
    const supportedEvent = textEvent({ body: "watch https://youtu.be/marQriyYulo" });
    const unsupportedEvent = textEvent({ body: "read https://example.com" });

    expect(getTimelineRowHeightVariant(supportedEvent)).toBe("default");
    expect(getTimelineRowHeightVariant(supportedEvent, { previewUrls: true })).toBe("url-preview");
    expect(getTimelineRowHeightVariant(unsupportedEvent, { previewUrls: true })).toBe("default");
    expect(getTimelineRowHeightVariant(textEvent({
      body: "formatted link",
      formattedBody: '<a href="https://vimeo.com/76979871">formatted link</a>',
    }), { previewUrls: true })).toBe("url-preview");
    expect(getTimelineRowHeightVariant(textEvent({
      body: "> https://youtu.be/marQriyYulo\n\nSounds good!",
      formattedBody: '<mx-reply><blockquote><a href="https://youtu.be/marQriyYulo">quoted</a></blockquote></mx-reply><p>Sounds good!</p>',
    }), { previewUrls: true })).toBe("default");
    expect(getTimelineRowHeightVariant(textEvent({
      body: "https://youtu.be/marQriyYulo",
      formattedBody: "<p>Visible text only</p>",
    }), { previewUrls: true })).toBe("default");
    expect(getTimelineRowHeightVariant(textEvent({
      body: "spoiler",
      formattedBody: '<p><span data-mx-spoiler><a href="https://youtu.be/marQriyYulo">hidden</a></span></p>',
    }), { previewUrls: true })).toBe("default");
    expect(getTimelineRowHeightVariant(textEvent({ body: "no links here" }), { previewUrls: true })).toBe("default");
  });

  it("uses the collapsed-image variant for default-collapsed image messages", () => {
    const event = imageEvent();

    expect(getTimelineRowHeightVariant(event)).toBe("default");
    expect(getTimelineRowHeightVariant(event, { collapseImagesByDefault: true })).toBe("collapsed-image");
  });

  it("accepts an injectable height estimator", () => {
    const event = textEvent();
    const calls: string[] = [];
    const estimator: TimelineHeightEstimator = {
      getVariant(estimatorEvent) {
        expect(estimatorEvent).toBe(event);
        return "url-preview";
      },
      estimateContentHeight(estimatorEvent, context) {
        expect(estimatorEvent).toBe(event);
        expect(context.contentWidth).toBe(320);
        calls.push(estimatorEvent.content.type);
        return 12;
      },
    };

    expect(getTimelineRowHeightVariant(event, { estimator })).toBe("url-preview");
    expect(estimateTimelineRowHeight({
      estimator,
      event,
      showSender: false,
      contentWidth: 320,
      repliedToEvent: null,
    })).toBe(22);
    expect(calls).toEqual(["Text"]);
  });

  it("separates measured heights by width, variant, and content signature", () => {
    const event = textEvent({ id: "$height-cache", body: "original" });
    setMeasuredTimelineRowHeight(event, 320, 41.2);

    expect(getMeasuredTimelineRowHeight(event, 320)).toBe(42);
    expect(getMeasuredTimelineRowHeight(event, 328)).toBeNull();
    expect(getMeasuredTimelineRowHeight(event, 320, "url-preview")).toBeNull();
    expect(getMeasuredTimelineRowHeight(textEvent({ id: "$height-cache", body: "edited" }), 320)).toBeNull();
  });

  it("estimates a positive row height with reply, edit, and reaction chrome", () => {
    const repliedToEvent = textEvent({ id: "$reply", body: "previous message" });
    const event = textEvent({
      id: "$row-height",
      body: "current message",
      isEdited: true,
      replyToEventId: "$reply",
      reactions: [{
        key: "👍",
        count: 2,
        senders: ["@alice:example.com", "@bob:example.com"],
        includes_self: false,
      }],
    });

    expect(estimateTimelineRowHeight({
      event,
      showSender: true,
      contentWidth: 320,
      repliedToEvent,
    })).toBeGreaterThan(80);
  });

  it("estimates default-collapsed image rows as compact chips", () => {
    const event = imageEvent({ width: 320, height: 240 });
    const expandedEstimate = estimateTimelineRowHeight({
      event,
      showSender: true,
      contentWidth: 320,
      repliedToEvent: null,
    });
    const collapsedEstimate = estimateTimelineRowHeight({
      event,
      showSender: true,
      contentWidth: 320,
      repliedToEvent: null,
      collapseImagesByDefault: true,
    });

    expect(collapsedEstimate).toBe(88);
    expect(expandedEstimate).toBeGreaterThan(collapsedEstimate ?? 0);
  });

  it("estimates mxc:// reactions using icon width and clamps overly long text reaction keys", () => {
    const mxcReactions: TimelineEventData["reactions"] = [
      { key: "mxc://matrix.example.org/long_custom_emoji_media_id_one", count: 1, senders: ["@a:example.org"], includes_self: false },
      { key: "mxc://matrix.example.org/long_custom_emoji_media_id_two", count: 2, senders: ["@a:example.org"], includes_self: false },
      { key: "mxc://matrix.example.org/long_custom_emoji_media_id_three", count: 3, senders: ["@a:example.org"], includes_self: false },
      { key: "mxc://matrix.example.org/long_custom_emoji_media_id_four", count: 4, senders: ["@a:example.org"], includes_self: false },
    ];
    expect(estimateReactionRows(mxcReactions, 320)).toBe(1);

    const longTextReaction: TimelineEventData["reactions"] = [
      { key: "x".repeat(200), count: 1, senders: ["@a:example.org"], includes_self: false },
    ];
    expect(estimateReactionRows(longTextReaction, 320)).toBe(1);
    expect(estimateReactionRows([
      ...longTextReaction,
      { key: "👍", count: 1, senders: ["@a:example.org"], includes_self: false },
    ], 320)).toBe(2);
  });
});
