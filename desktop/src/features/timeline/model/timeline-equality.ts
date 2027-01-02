import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { timelineItemId } from "./timeline-normalize";

function statusEqual(a: TimelineEventData["status"], b: TimelineEventData["status"]): boolean {
  if (a === b) return true;
  if (typeof a === "object" && a && typeof b === "object" && b && "Error" in a && "Error" in b) {
    return a.Error.message === b.Error.message;
  }
  return false;
}

function localSendStateEqual(
  a: TimelineEventData["local_send_state"],
  b: TimelineEventData["local_send_state"],
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (a === "Sending" || b === "Sending") return a === b;
  if ("Sent" in a && "Sent" in b) return a.Sent.event_id === b.Sent.event_id;
  if ("Error" in a && "Error" in b) {
    return a.Error.message === b.Error.message
      && (a.Error.is_recoverable ?? false) === (b.Error.is_recoverable ?? false)
      && (a.Error.failure?.contract_version ?? null) === (b.Error.failure?.contract_version ?? null)
      && (a.Error.failure?.failure_revision ?? null) === (b.Error.failure?.failure_revision ?? null);
  }
  return false;
}

function reactionsEqual(a: TimelineEventData["reactions"], b: TimelineEventData["reactions"]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.key !== right.key
      || left.count !== right.count
      || left.failed !== right.failed
      || left.includes_self !== right.includes_self
      || left.senders.length !== right.senders.length
      || (left.senders !== right.senders && left.senders.some((sender, index) => sender !== right.senders[index]))
    ) {
      return false;
    }
  }
  return true;
}

function contentEqual(a: TimelineEventData["content"], b: TimelineEventData["content"]): boolean {
  if (a.type !== b.type) return false;
  switch (a.type) {
    case "Text":
      return a.body === (b as typeof a).body
        && a.formatted_body === (b as typeof a).formatted_body
        && a.format === (b as typeof a).format;
    case "Image":
      return a.body === (b as typeof a).body
        && a.url === (b as typeof a).url
        && a.source_json === (b as typeof a).source_json
        && a.mime_type === (b as typeof a).mime_type
        && a.width === (b as typeof a).width
        && a.height === (b as typeof a).height
        && a.thumbnail_url === (b as typeof a).thumbnail_url
        && a.thumbnail_mime_type === (b as typeof a).thumbnail_mime_type
        && a.blurhash === (b as typeof a).blurhash
        && a.size === (b as typeof a).size
        && a.is_animated === (b as typeof a).is_animated;
    case "Video":
      return a.body === (b as typeof a).body
        && a.url === (b as typeof a).url
        && a.source_json === (b as typeof a).source_json
        && a.mime_type === (b as typeof a).mime_type
        && a.width === (b as typeof a).width
        && a.height === (b as typeof a).height
        && a.thumbnail_url === (b as typeof a).thumbnail_url
        && a.thumbnail_mime_type === (b as typeof a).thumbnail_mime_type
        && a.duration_ms === (b as typeof a).duration_ms
        && a.size === (b as typeof a).size;
    case "File":
      return a.body === (b as typeof a).body
        && a.url === (b as typeof a).url
        && a.source_json === (b as typeof a).source_json
        && a.mime_type === (b as typeof a).mime_type
        && a.size === (b as typeof a).size;
    case "Audio":
      return a.body === (b as typeof a).body
        && a.url === (b as typeof a).url
        && a.source_json === (b as typeof a).source_json
        && a.mime_type === (b as typeof a).mime_type
        && a.duration_ms === (b as typeof a).duration_ms
        && a.size === (b as typeof a).size;
    case "Location":
      return a.body === (b as typeof a).body
        && a.geo_uri === (b as typeof a).geo_uri;
    case "Sticker": {
      const other = b as typeof a;
      return a.body === other.body
        && a.url === other.url
        && (a.source_json ?? null) === (other.source_json ?? null)
        && (a.mime_type ?? null) === (other.mime_type ?? null)
        && (a.width ?? null) === (other.width ?? null)
        && (a.height ?? null) === (other.height ?? null)
        && (a.size ?? null) === (other.size ?? null)
        && (a.thumbnail_url ?? null) === (other.thumbnail_url ?? null)
        && (a.thumbnail_source_json ?? null) === (other.thumbnail_source_json ?? null)
        && (a.thumbnail_mime_type ?? null) === (other.thumbnail_mime_type ?? null)
        && (a.is_animated ?? null) === (other.is_animated ?? null);
    }
    case "Notice":
    case "Emote":
      return a.body === (b as typeof a).body
        && a.formatted_body === (b as typeof a).formatted_body;
    case "State":
      return a.state_type === (b as typeof a).state_type
        && a.description === (b as typeof a).description;
    case "Encrypted":
      return a.reason === (b as typeof a).reason;
    case "Unknown":
      return a.event_type === (b as typeof a).event_type;
    case "Redacted":
      return true;
    default:
      return false;
  }
}

function replyDetailsEqual(
  a: TimelineEventData["reply_details"],
  b: TimelineEventData["reply_details"],
): boolean {
  if (a === b) return true;
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;

  switch (a.state) {
    case "Unavailable":
      return b.state === "Unavailable";
    case "Pending":
      return b.state === "Pending";
    case "Error":
      return b.state === "Error" && a.message === b.message;
    case "Ready":
      return b.state === "Ready"
        && a.event.sender_id === b.event.sender_id
        && a.event.sender_name === b.event.sender_name
        && a.event.sender_avatar_url === b.event.sender_avatar_url
        && a.event.timestamp === b.event.timestamp
        && a.event.is_edited === b.event.is_edited
        && a.event.is_redacted === b.event.is_redacted
        && contentEqual(a.event.content, b.event.content);
    default:
      a satisfies never;
      return false;
  }
}

export function reuseExistingEvent(
  previousById: Map<string, TimelineEventData>,
  next: TimelineEventData,
): TimelineEventData {
  const previous = previousById.get(next.timeline_item_id);
  if (!previous) return next;
  if (previous.event_or_transaction_id !== next.event_or_transaction_id) return next;
  if (previous.remote_event_id !== next.remote_event_id) return next;
  if (previous.transaction_id !== next.transaction_id) return next;
  if (previous.is_remote !== next.is_remote) return next;
  if (previous.timestamp !== next.timestamp) return next;
  if (previous.sender_id !== next.sender_id) return next;
  if (previous.sender_name !== next.sender_name) return next;
  if (previous.sender_avatar_url !== next.sender_avatar_url) return next;
  if (previous.thread_root_event_id !== next.thread_root_event_id) return next;
  if (previous.thread_reply_count !== next.thread_reply_count) return next;
  if (previous.reply_to_event_id !== next.reply_to_event_id) return next;
  if (!replyDetailsEqual(previous.reply_details, next.reply_details)) return next;
  if (previous.is_edited !== next.is_edited) return next;
  if (!statusEqual(previous.status, next.status)) return next;
  if (!localSendStateEqual(previous.local_send_state, next.local_send_state)) return next;
  if (!reactionsEqual(previous.reactions, next.reactions)) return next;
  if (!contentEqual(previous.content, next.content)) return next;
  return previous;
}

export function reuseExistingTimelineItem(
  previousById: Map<string, TimelineItemData>,
  previousEventsById: Map<string, TimelineEventData>,
  next: TimelineItemData,
): TimelineItemData {
  const previous = previousById.get(timelineItemId(next));
  if (!previous || previous.type !== next.type) return next;

  if (next.type === "Event") {
    const event = reuseExistingEvent(previousEventsById, next.event);
    return previous.type === "Event" && event === previous.event ? previous : { ...next, event };
  }

  if (next.type === "DateDivider") {
    return previous.type === "DateDivider" && previous.timestamp === next.timestamp ? previous : next;
  }

  return previous;
}

export function detectPurePrepend(
  current: TimelineEventData[],
  next: TimelineEventData[],
): number | null {
  if (next.length <= current.length) return null;
  const overlap = current.length;
  const tailStart = next.length - overlap;
  for (let i = 0; i < overlap; i++) {
    if (next[tailStart + i]!.timeline_item_id !== current[i]!.timeline_item_id) return null;
  }
  return tailStart;
}
