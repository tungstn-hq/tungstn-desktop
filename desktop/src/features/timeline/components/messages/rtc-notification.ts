import type { TimelineEventData } from "@/core/types";

export const RTC_NOTIFICATION_SENDER_TS_MAX_SKEW_MS = 20_000;

const HIDDEN_RTC_FALLBACK_RAW_TYPES = new Set([
  "org.matrix.msc3401.call.member",
  "m.call.member",
  "org.matrix.msc4143.rtc.member",
  "m.rtc.member",
  "org.matrix.msc4075.call.notify",
  "m.call.notify",
]);

type RtcNotificationContent = Extract<
  TimelineEventData["content"],
  { type: "RtcNotification" }
>;

type DisplayTimestampEvent = {
  content: TimelineEventData["content"];
  timestamp: number;
  raw_json?: unknown;
};

function rawEventType(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || !("type" in raw)) return null;
  const type = (raw as { type?: unknown }).type;
  return typeof type === "string" ? type : null;
}

function rawSenderTs(raw: unknown): number | null {
  if (typeof raw !== "object" || raw === null || !("content" in raw)) return null;
  const content = (raw as { content?: unknown }).content;
  if (typeof content !== "object" || content === null || !("sender_ts" in content)) {
    return null;
  }
  const senderTs = (content as { sender_ts?: unknown }).sender_ts;
  return typeof senderTs === "number" ? senderTs : null;
}

/**
 * Defensively hide stale cached timeline entries that were previously mapped
 * from MatrixRTC membership or deprecated `call.notify` events into
 * `RtcNotification`.
 */
export function isHiddenRtcTimelineFallback(event: TimelineEventData): boolean {
  if (event.content.type !== "RtcNotification") return false;
  const type = rawEventType(event.raw_json);
  return type !== null && HIDDEN_RTC_FALLBACK_RAW_TYPES.has(type);
}

/**
 * Resolve audio vs. video intent for a real `m.rtc.notification` event.
 *
 * Uses the notification's `m.call.intent` when present, falls back to the active
 * call's membership consensus intent (MSC4075 moves intent to member events),
 * and defaults omitted intent to video to match Element Web's `CallTileViewModel`.
 */
export function isRtcNotificationVideoCall(content: RtcNotificationContent): boolean {
  const resolvedIntent = content.call_intent ?? content.active_call?.call_intent ?? null;
  return resolvedIntent !== "audio";
}

export function isRtcNotificationCallActive(content: RtcNotificationContent): boolean {
  return (content.active_call?.active_member_count ?? 0) > 0;
}

/**
 * Per MSC4075, receivers SHOULD display `sender_ts` on `m.rtc.notification`
 * unless `|sender_ts - origin_server_ts| > 20_000 ms`, in which case they fall
 * back to `origin_server_ts`.
 */
export function resolveEventDisplayTimestamp(event: DisplayTimestampEvent): number {
  if (event.content.type !== "RtcNotification") return event.timestamp;
  const candidate = event.content.sender_ts ?? rawSenderTs(event.raw_json);
  if (typeof candidate !== "number" || !Number.isFinite(candidate) || candidate < 0) {
    return event.timestamp;
  }
  return Math.abs(candidate - event.timestamp) > RTC_NOTIFICATION_SENDER_TS_MAX_SKEW_MS
    ? event.timestamp
    : candidate;
}
