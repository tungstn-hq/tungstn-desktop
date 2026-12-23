import { describe, expect, it } from "vitest";
import type { TimelineEventData } from "@/core/types";
import { buildMessageListBaseItems, buildMessagePanelRows } from "./message-panel-rows";
import { item, textEvent } from "./message-panel-test-utils";

const LEGACY_CALL_NOTIFY_EVENT_TYPE = "org.matrix.msc4075.call.notify";
const CALL_MEMBER_EVENT_TYPE = "org.matrix.msc3401.call.member";
const RTC_NOTIFICATION_EVENT_TYPE = "org.matrix.msc4075.rtc.notification";

function rtcNotificationEvent(params: {
    id: string;
    rawType: string;
    senderId?: string;
    senderName?: string;
    timestamp?: number;
}): TimelineEventData {
    return {
        ...textEvent({
            id: params.id,
            senderId: params.senderId,
            senderName: params.senderName,
            timestamp: params.timestamp,
        }),
        content: {
            type: "RtcNotification",
            call_intent: "video",
            declined_by_user_ids: [],
        },
        raw_json: { type: params.rawType },
    };
}

describe("buildMessagePanelRows sender grouping", () => {
    it("continues adjacent messages from the same sender within five minutes", () => {
        const first = textEvent({ id: "$first", timestamp: 1_700_000_000_000 });
        const second = textEvent({ id: "$second", timestamp: 1_700_000_120_000 });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(first), item(second)],
            showStateEvents: false,
        });

        const eventRows = rows.filter((row) => row.kind === "event");
        expect(eventRows.map((row) => row.showSender)).toEqual([true, false]);
    });

    it("does not collapse a reply into a same-sender continuation", () => {
        const first = textEvent({ id: "$first", timestamp: 1_700_000_000_000 });
        const reply = textEvent({
            id: "$reply",
            timestamp: 1_700_000_120_000,
            replyToEventId: "$target",
        });
        const target = textEvent({
            id: "$target",
            senderId: "@bob:example.com",
            senderName: "Bob",
            timestamp: 1_700_000_060_000,
        });

        const rows = buildMessagePanelRows({
            eventById: new Map([[target.remote_event_id!, target]]),
            hitStart: false,
            items: [item(first), item(reply)],
            showStateEvents: false,
        });

        const eventRows = rows.filter((row) => row.kind === "event");
        expect(eventRows.map((row) => row.showSender)).toEqual([true, true]);
        expect(eventRows[1]?.repliedToEvent).toBe(target);
    });

    it("updates cached sender display decisions when reply metadata appears", () => {
        const first = textEvent({ id: "$first", timestamp: 1_700_000_000_000 });
        const original = textEvent({ id: "$event", timestamp: 1_700_000_120_000 });
        const reply = textEvent({
            id: "$event",
            timestamp: 1_700_000_120_000,
            replyToEventId: "$target",
        });
        const target = textEvent({
            id: "$target",
            senderId: "@bob:example.com",
            senderName: "Bob",
            timestamp: 1_700_000_060_000,
        });
        const senderDisplayCache = new Map();

        const originalRows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(first), item(original)],
            senderDisplayCache,
            showStateEvents: false,
        }).filter((row) => row.kind === "event");
        expect(originalRows.map((row) => row.showSender)).toEqual([true, false]);

        const replyRows = buildMessagePanelRows({
            eventById: new Map([[target.remote_event_id!, target]]),
            hitStart: false,
            items: [item(first), item(reply)],
            senderDisplayCache,
            showStateEvents: false,
        }).filter((row) => row.kind === "event");

        expect(replyRows.map((row) => row.showSender)).toEqual([true, true]);
    });

    it("keeps an already-rendered event from collapsing into a continuation after older history is prepended", () => {
        const older = textEvent({ id: "$older", timestamp: 1_700_000_000_000 });
        const existing = textEvent({ id: "$existing", timestamp: 1_700_000_120_000 });
        const senderDisplayCache = new Map();

        const initialRows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(existing)],
            senderDisplayCache,
            showStateEvents: false,
        });
        expect(initialRows.find((row) => row.kind === "event")?.showSender).toBe(true);

        const prependedRows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(older), item(existing)],
            senderDisplayCache,
            showStateEvents: false,
        });

        const eventRows = prependedRows.filter((row) => row.kind === "event");
        expect(eventRows.map((row) => row.showSender)).toEqual([true, true]);
    });

    it("shows a sender again when an interleaved event breaks a cached continuation", () => {
        const bobFirst = textEvent({
            id: "$bob-first",
            senderId: "@bob:example.com",
            senderName: "Bob",
            timestamp: 1_700_000_000_000,
        });
        const bobSecond = textEvent({
            id: "$bob-second",
            senderId: "@bob:example.com",
            senderName: "Bob",
            timestamp: 1_700_000_002_000,
        });
        const aliceInterleaved = textEvent({
            id: "$alice-interleaved",
            senderId: "@alice:example.com",
            senderName: "Alice",
            timestamp: 1_700_000_001_000,
        });
        const senderDisplayCache = new Map();

        const initialRows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(bobFirst), item(bobSecond)],
            senderDisplayCache,
            showStateEvents: false,
        }).filter((row) => row.kind === "event");
        expect(initialRows.map((row) => row.showSender)).toEqual([true, false]);

        const interleavedRows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(bobFirst), item(aliceInterleaved), item(bobSecond)],
            senderDisplayCache,
            showStateEvents: false,
        }).filter((row) => row.kind === "event");

        expect(interleavedRows.map((row) => row.showSender)).toEqual([true, true, true]);
    });

    it("breaks continuation across state events and hides state events outside developer mode", () => {
        const first = textEvent({ id: "$first" });
        const state = textEvent({ id: "$state", contentType: "State" });
        const second = textEvent({ id: "$second", timestamp: first.timestamp + 1_000 });

        const hiddenRows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(first), item(state), item(second)],
            showStateEvents: false,
        });
        expect(hiddenRows.filter((row) => row.kind === "event").map((row) => row.event.timeline_item_id))
            .toEqual(["$first", "$second"]);

        const visibleRows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(first), item(state), item(second)],
            showStateEvents: true,
        });
        expect(visibleRows.filter((row) => row.kind === "event").map((row) => row.showSender))
            .toEqual([true, true, true]);
    });

    it("keeps redacted events visible and breaks continuation around them", () => {
        const first = textEvent({ id: "$first" });
        const redacted = textEvent({ id: "$redacted", contentType: "Redacted", timestamp: first.timestamp + 1_000 });
        const second = textEvent({ id: "$second", timestamp: first.timestamp + 2_000 });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(first), item(redacted), item(second)],
            showStateEvents: false,
        });

        const eventRows = rows.filter((row) => row.kind === "event");
        expect(eventRows.map((row) => row.event.timeline_item_id)).toEqual(["$first", "$redacted", "$second"]);
        expect(eventRows.map((row) => row.showSender)).toEqual([true, true, true]);
    });

    it("adds an opening date separator only when the start of the room is loaded", () => {
        const first = textEvent({ id: "$first" });

        expect(buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(first)],
            showStateEvents: false,
        })[0]?.kind).toBe("event");

        expect(buildMessagePanelRows({
            eventById: new Map(),
            hitStart: true,
            items: [item(first)],
            showStateEvents: false,
        })[0]?.kind).toBe("date-separator");
    });
});

describe("buildMessagePanelRows ignored users", () => {
    it("hides ignored sender events but keeps state events", () => {
        const ignored = textEvent({
            id: "$ignored",
            senderId: "@ignored:example.com",
            senderName: "Ignored",
        });
        const visible = textEvent({
            id: "$visible",
            senderId: "@alice:example.com",
            senderName: "Alice",
        });
        const stateEvent: TimelineEventData = {
            ...textEvent({
                id: "$state",
                senderId: "@ignored:example.com",
                senderName: "Ignored",
            }),
            content: {
                type: "State",
                state_type: "m.room.name",
                description: "Room renamed",
            },
        };

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            ignoredUserIds: new Set(["@ignored:example.com"]),
            items: [item(ignored), item(stateEvent), item(visible)],
            showStateEvents: true,
        }).filter((row) => row.kind === "event");

        expect(rows.map((row) => row.event.event_or_transaction_id)).toEqual([
            "$state",
            "$visible",
        ]);
    });

    it("omits ignored sender events from base list items", () => {
        const ignored = textEvent({
            id: "$ignored",
            senderId: "@ignored:example.com",
            senderName: "Ignored",
        });
        const visible = textEvent({
            id: "$visible",
            senderId: "@alice:example.com",
            senderName: "Alice",
        });

        const rows = buildMessageListBaseItems({
            ignoredUserIds: new Set(["@ignored:example.com"]),
            items: [item(ignored), item(visible)],
            showSkeletons: false,
            showStateEvents: false,
        });

        expect(rows.map((row) => row.kind === "event" ? row.event.event_or_transaction_id : row.kind))
            .toEqual(["$visible"]);
    });
});

describe("buildMessagePanelRows MatrixRTC fallback filtering", () => {
    it("drops stale cached legacy call.notify and call.member fallbacks even when alone", () => {
        const legacyNotify = rtcNotificationEvent({
            id: "$legacy-call",
            rawType: LEGACY_CALL_NOTIFY_EVENT_TYPE,
        });
        const callMember = rtcNotificationEvent({
            id: "$member-call",
            rawType: CALL_MEMBER_EVENT_TYPE,
        });
        const rtcMember = rtcNotificationEvent({
            id: "$rtc-member-call",
            rawType: "org.matrix.msc4143.rtc.member",
        });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(legacyNotify), item(callMember), item(rtcMember)],
            showStateEvents: false,
        });

        expect(rows.filter((row) => row.kind === "event")).toEqual([]);
    });

    it("keeps real rtc.notification events while dropping callee call.member events from another sender", () => {
        const incoming = rtcNotificationEvent({
            id: "$rich-call",
            rawType: RTC_NOTIFICATION_EVENT_TYPE,
            senderId: "@bob:example.com",
            senderName: "Bob",
            timestamp: 1_700_000_000_000,
        });
        const calleeMember = rtcNotificationEvent({
            id: "$callee-member",
            rawType: CALL_MEMBER_EVENT_TYPE,
            senderId: "@alice:example.com",
            senderName: "Alice",
            timestamp: 1_700_000_011_000,
        });
        const heartbeatMember = rtcNotificationEvent({
            id: "$heartbeat-member",
            rawType: CALL_MEMBER_EVENT_TYPE,
            senderId: "@alice:example.com",
            senderName: "Alice",
            timestamp: 1_700_000_101_000,
        });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(incoming), item(calleeMember), item(heartbeatMember)],
            showStateEvents: false,
        });

        expect(rows.filter((row) => row.kind === "event").map((row) => row.event.timeline_item_id))
            .toEqual(["$rich-call"]);
    });

    it("filters stale fallback entries from list base items", () => {
        const fallback = rtcNotificationEvent({
            id: "$member-call",
            rawType: CALL_MEMBER_EVENT_TYPE,
            timestamp: 1_700_000_000_000,
        });
        const notification = rtcNotificationEvent({
            id: "$rich-call",
            rawType: RTC_NOTIFICATION_EVENT_TYPE,
            timestamp: 1_700_000_000_500,
        });

        const listItems = buildMessageListBaseItems({
            items: [item(fallback), item(notification)],
            showSkeletons: false,
            showStateEvents: false,
        });

        expect(listItems.filter((row) => row.kind === "event").map((row) => row.event.timeline_item_id))
            .toEqual(["$rich-call"]);
    });
});
