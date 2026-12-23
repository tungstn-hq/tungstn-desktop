import { describe, expect, it } from "vitest";
import type { TimelineEventData } from "@/core/types";
import {
  isHiddenRtcTimelineFallback,
  isRtcNotificationCallActive,
  isRtcNotificationVideoCall,
  resolveEventDisplayTimestamp,
  RTC_NOTIFICATION_SENDER_TS_MAX_SKEW_MS,
} from "./rtc-notification";

function makeRtcEvent(
  overrides: Partial<TimelineEventData> = {},
  contentOverrides: Partial<
    Extract<TimelineEventData["content"], { type: "RtcNotification" }>
  > = {},
): TimelineEventData {
  return {
    timeline_item_id: "$rtc",
    event_or_transaction_id: "$rtc",
    remote_event_id: "$rtc",
    transaction_id: null,
    is_remote: true,
    local_send_state: null,
    sender_id: "@alice:example.org",
    sender_name: "Alice",
    sender_avatar_url: null,
    timestamp: 1_700_000_000_000,
    content: {
      type: "RtcNotification",
      call_intent: "audio",
      declined_by_user_ids: [],
      ...contentOverrides,
    },
    status: "Synced",
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    thread_root_event_id: null,
    thread_reply_count: null,
    latest_thread_reply: null,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
    raw_json: null,
    ...overrides,
  };
}

describe("rtc-notification helpers", () => {
  it("hides stale cached membership and legacy call.notify fallbacks", () => {
    for (const rawType of [
      "org.matrix.msc3401.call.member",
      "m.call.member",
      "org.matrix.msc4143.rtc.member",
      "m.rtc.member",
      "org.matrix.msc4075.call.notify",
      "m.call.notify",
    ]) {
      expect(
        isHiddenRtcTimelineFallback(makeRtcEvent({ raw_json: { type: rawType } })),
      ).toBe(true);
    }

    for (const rawType of ["org.matrix.msc4075.rtc.notification", "m.rtc.notification"]) {
      expect(
        isHiddenRtcTimelineFallback(makeRtcEvent({ raw_json: { type: rawType } })),
      ).toBe(false);
    }
    expect(isHiddenRtcTimelineFallback(makeRtcEvent({ raw_json: null }))).toBe(false);
  });

  it("resolves call intent from notification, active consensus, or video default", () => {
    expect(
      isRtcNotificationVideoCall({
        type: "RtcNotification",
        call_intent: "audio",
        declined_by_user_ids: [],
      }),
    ).toBe(false);
    expect(
      isRtcNotificationVideoCall({
        type: "RtcNotification",
        call_intent: "video",
        declined_by_user_ids: [],
      }),
    ).toBe(true);
    expect(
      isRtcNotificationVideoCall({
        type: "RtcNotification",
        call_intent: null,
        declined_by_user_ids: [],
      }),
    ).toBe(true);
    expect(
      isRtcNotificationVideoCall({
        type: "RtcNotification",
        call_intent: null,
        declined_by_user_ids: [],
        active_call: {
          active_member_count: 1,
          call_intent: "audio",
          is_joined: false,
          call_started_ts: null,
        },
      }),
    ).toBe(false);
    expect(
      isRtcNotificationCallActive({
        type: "RtcNotification",
        call_intent: "audio",
        declined_by_user_ids: [],
        active_call: {
          active_member_count: 0,
          call_intent: "audio",
          is_joined: false,
          call_started_ts: null,
        },
      }),
    ).toBe(false);
  });

  it("uses sender_ts within 20s of origin_server_ts per MSC4075", () => {
    const originTs = 1_700_000_050_000;
    expect(
      resolveEventDisplayTimestamp(
        makeRtcEvent({ timestamp: originTs }, { sender_ts: originTs - 250 }),
      ),
    ).toBe(originTs - 250);
    expect(
      resolveEventDisplayTimestamp(
        makeRtcEvent(
          { timestamp: originTs },
          { sender_ts: originTs + RTC_NOTIFICATION_SENDER_TS_MAX_SKEW_MS },
        ),
      ),
    ).toBe(originTs + RTC_NOTIFICATION_SENDER_TS_MAX_SKEW_MS);
    expect(
      resolveEventDisplayTimestamp(
        makeRtcEvent(
          { timestamp: originTs },
          { sender_ts: originTs - RTC_NOTIFICATION_SENDER_TS_MAX_SKEW_MS - 1 },
        ),
      ),
    ).toBe(originTs);
    expect(
      resolveEventDisplayTimestamp(
        makeRtcEvent(
          { timestamp: originTs },
          { sender_ts: originTs + RTC_NOTIFICATION_SENDER_TS_MAX_SKEW_MS + 1 },
        ),
      ),
    ).toBe(originTs);
    expect(
      resolveEventDisplayTimestamp(
        makeRtcEvent({
          timestamp: originTs,
          raw_json: { content: { sender_ts: originTs - 1_500 } },
        }),
      ),
    ).toBe(originTs - 1_500);
    expect(
      resolveEventDisplayTimestamp(
        makeRtcEvent({
          timestamp: originTs,
          content: { type: "Text", body: "hi", formatted_body: null, format: null },
          raw_json: { content: { sender_ts: originTs - 500 } },
        }),
      ),
    ).toBe(originTs);
  });
});
