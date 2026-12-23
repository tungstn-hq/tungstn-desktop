import type { TimelineEventData } from "@/core/types";

/**
 * The event fields needed to render a reply preview.
 *
 * Both a full timeline event and matrix-sdk-ui's embedded reply event satisfy
 * this shape, so callers do not need to fabricate a TimelineEventData value.
 */
export type ReplyPreviewEvent = Pick<
  TimelineEventData,
  | "content"
  | "is_edited"
  | "is_redacted"
  | "sender_avatar_url"
  | "sender_id"
  | "sender_name"
  | "timestamp"
>;
