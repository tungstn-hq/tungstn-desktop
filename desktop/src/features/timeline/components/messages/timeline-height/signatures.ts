import type { TimelineEventData } from "@/core/types";
import type { TimelineRowHeightVariant } from "./model";

function textSignature(value: string | null | undefined): string {
  if (!value) return "0:0";
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return `${value.length}:${(hash >>> 0).toString(36)}`;
}

export function eventContentHeightSignature(event: TimelineEventData): string {
  const reactionSignature = event.reactions
    .map((reaction) => `${reaction.key}:${reaction.count}`)
    .join(",");
  const common = [
    event.content.type,
    event.is_edited ? "edited" : "plain",
    event.reply_to_event_id ?? "",
    reactionSignature,
  ].join("|");

  switch (event.content.type) {
    case "Text":
      return `${common}|${textSignature(event.content.body)}:${textSignature(event.content.formatted_body)}:${event.content.format ?? ""}`;
    case "Notice":
    case "Emote":
      return `${common}|${textSignature(event.content.body)}:${textSignature(event.content.formatted_body)}`;
    case "Image":
      return `${common}|${event.content.width ?? 0}x${event.content.height ?? 0}:${event.content.thumbnail_url ? 1 : 0}:${event.content.size ?? 0}:${event.content.url ? 1 : 0}:${textSignature(event.content.body)}`;
    case "Video":
      return `${common}|${event.content.width ?? 0}x${event.content.height ?? 0}:${event.content.thumbnail_url ? 1 : 0}:${event.content.thumbnail_mime_type ?? ""}:${event.content.mime_type ?? ""}:${event.content.duration_ms ?? 0}:${event.content.size ?? 0}:${event.content.url ? 1 : 0}:${event.content.source_json ? 1 : 0}:${textSignature(event.content.body)}`;
    case "File":
      return `${common}|${textSignature(event.content.body)}:${event.content.mime_type ?? ""}:${event.content.size ?? 0}:${event.content.url ? 1 : 0}:${event.content.source_json ? 1 : 0}`;
    case "Audio":
      return `${common}|${textSignature(event.content.body)}:${event.content.mime_type ?? ""}:${event.content.duration_ms ?? 0}:${event.content.size ?? 0}:${event.content.url ? 1 : 0}:${event.content.source_json ? 1 : 0}`;
    case "Location":
      return `${common}|${textSignature(event.content.body)}:${textSignature(event.content.geo_uri)}`;
    case "Sticker":
      return `${common}|${textSignature(event.content.body)}:${event.content.url ? 1 : 0}`;
    case "State":
      return `${common}|${event.content.state_type}:${textSignature(event.content.description)}`;
    case "RtcNotification": {
      const active = event.content.active_call;
      let activeKey = "0";
      if (active && active.active_member_count > 0) {
        const joinedFlag = active.is_joined ? "1" : "0";
        activeKey = `1:${joinedFlag}:${active.call_intent ?? ""}`;
      }
      return `${common}|${event.content.call_intent ?? ""}:${event.content.declined_by_user_ids.join(",")}:${activeKey}`;
    }
    case "RtcDecline":
      return `${common}|${event.content.notification_event_id}`;
    case "Encrypted":
      return `${common}|${textSignature(event.content.reason)}`;
    case "Unknown":
      return `${common}|${event.content.event_type}`;
    case "Redacted":
      return common;
  }
}

export function measuredCacheKey(
  event: TimelineEventData,
  widthBucket: number,
  variant: TimelineRowHeightVariant,
): string {
  return `${event.timeline_item_id}:${widthBucket}:${variant}:${eventContentHeightSignature(event)}`;
}
