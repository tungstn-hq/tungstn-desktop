import { describe, expect, it } from "vitest";
import { buildMessagePanelRows } from "./message-panel-rows";
import { dateDivider, item, textEvent } from "./message-panel-test-utils";

describe("buildMessagePanelRows date dividers and read markers", () => {
    it("collapses hidden state-only date dividers to the last divider before visible events", () => {
        const state16 = textEvent({
            id: "$state-16",
            contentType: "State",
            timestamp: Date.UTC(2026, 5, 16, 12),
        });
        const state17 = textEvent({
            id: "$state-17",
            contentType: "State",
            timestamp: Date.UTC(2026, 5, 17, 12),
        });
        const visible19 = textEvent({
            id: "$visible-19",
            timestamp: Date.UTC(2026, 5, 19, 12),
        });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [
                dateDivider("date-16", state16.timestamp),
                item(state16),
                dateDivider("date-17", state17.timestamp),
                item(state17),
                dateDivider("date-19", visible19.timestamp),
                item(visible19),
            ],
            showStateEvents: false,
        });

        expect(rows.map((row) => row.kind)).toEqual(["date-separator", "event"]);
        expect(rows[0]).toMatchObject({ kind: "date-separator", key: "date-19" });
    });

    it("keeps date dividers before state events when state events are rendered", () => {
        const state16 = textEvent({
            id: "$state-16",
            contentType: "State",
            timestamp: Date.UTC(2026, 5, 16, 12),
        });
        const state17 = textEvent({
            id: "$state-17",
            contentType: "State",
            timestamp: Date.UTC(2026, 5, 17, 12),
        });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [
                dateDivider("date-16", state16.timestamp),
                item(state16),
                dateDivider("date-17", state17.timestamp),
                item(state17),
            ],
            showStateEvents: true,
        });

        expect(rows.map((row) => row.kind)).toEqual([
            "date-separator",
            "event",
            "date-separator",
            "event",
        ]);
        expect(rows.filter((row) => row.kind === "date-separator").map((row) => row.key))
            .toEqual(["date-16", "date-17"]);
    });

    it("attaches the marker to the last SDK date divider before a visible event", () => {
        const state16 = textEvent({
            id: "$state-16",
            contentType: "State",
            timestamp: Date.UTC(2026, 5, 16, 12),
        });
        const visible21 = textEvent({
            id: "$visible-21",
            timestamp: Date.UTC(2026, 5, 21, 12),
        });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [
                dateDivider("date-16", state16.timestamp),
                item(state16),
                dateDivider("date-21", visible21.timestamp),
                { type: "ReadMarker", timeline_item_id: "read-marker" },
                item(visible21),
            ],
            showStateEvents: false,
        });

        expect(rows.map((row) => row.kind)).toEqual(["date-separator", "event"]);
        expect(rows[0]).toMatchObject({ kind: "date-separator", key: "date-21", scrollToken: "date-21", readMarkerId: "read-marker" });
    });

    it("preserves a standalone SDK read marker when the beginning of the day is outside the window", () => {
        const unread = textEvent({ id: "$unread" });
        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [
                { type: "ReadMarker", timeline_item_id: "read-marker" },
                item(unread),
            ],
            showStateEvents: false,
        });

        expect(rows[0]).toEqual({
            kind: "read-marker",
            key: "read-marker",
        });
        expect(rows[1]?.kind).toBe("event");
    });

    it("carries the marker across ignored and hidden events to their next visible day", () => {
        const read = textEvent({ id: "$read", timestamp: new Date(2026, 10, 23, 20).getTime() });
        const hidden = textEvent({ id: "$state", contentType: "State", timestamp: new Date(2026, 10, 24, 10).getTime() });
        const ignored = textEvent({ id: "$ignored", senderId: "@ignored:example.com", timestamp: hidden.timestamp });
        const unread = textEvent({ id: "$unread", timestamp: new Date(2026, 10, 25, 9).getTime() });
        for (const withSdkDate of [true, false]) {
            const rows = buildMessagePanelRows({
                eventById: new Map(), hitStart: true, showStateEvents: false,
                ignoredUserIds: new Set([ignored.sender_id]),
                items: [
                    item(read), { type: "ReadMarker", timeline_item_id: "marker" },
                    dateDivider("hidden-day", hidden.timestamp), item(hidden), item(ignored),
                    ...(withSdkDate ? [dateDivider("visible-day", unread.timestamp)] : []), item(unread),
                ],
            });
            const token = withSdkDate ? "visible-day" : "date:$unread";
            expect(rows.map(row => row.kind)).toEqual(["date-separator", "event", "date-separator", "event"]);
            expect(rows[2]).toMatchObject({ timestamp: unread.timestamp, readMarkerId: "marker", key: token, scrollToken: token });
        }
    });

    it("keeps the date heading at the start of the day when unread messages begin later", () => {
        const read = textEvent({ id: "$read" });
        const unread = textEvent({ id: "$unread", timestamp: read.timestamp + 1 });
        const rows = buildMessagePanelRows({
            eventById: new Map(), hitStart: true, showStateEvents: false,
            items: [item(read), { type: "ReadMarker", timeline_item_id: "mid-day" }, item(unread)],
        });
        expect(rows.map(row => row.kind)).toEqual(["date-separator", "event", "read-marker", "event"]);
        expect(rows[0]).toMatchObject({ key: "date:$read", readMarkerId: undefined });
        expect(rows[2]).toEqual({ kind: "read-marker", key: "mid-day" });
    });

    it("omits SDK read marker rows when read markers are disabled", () => {
        const unread = textEvent({ id: "$unread" });
        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [
                { type: "ReadMarker", timeline_item_id: "read-marker" },
                item(unread),
            ],
            showReadMarkers: false,
            showStateEvents: false,
        });

        expect(rows.map((row) => row.kind)).toEqual(["event"]);
    });

    it("drops a read marker when only hidden state events follow it", () => {
        const state = textEvent({ id: "$state", contentType: "State" });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [
                { type: "ReadMarker", timeline_item_id: "read-marker" },
                dateDivider("hidden-day", state.timestamp),
                item(state),
            ],
            showStateEvents: false,
        });

        expect(rows).toEqual([]);
    });

    it("keeps a read marker before state events when state events are rendered", () => {
        const state = textEvent({ id: "$state", contentType: "State" });

        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [
                { type: "ReadMarker", timeline_item_id: "read-marker" },
                item(state),
            ],
            showStateEvents: true,
        });

        expect(rows.map((row) => row.kind)).toEqual(["read-marker", "event"]);
    });

    it("synthesizes a timeline-start row at hitStart when requested and no SDK TimelineStart exists", () => {
        const first = textEvent({ id: "$first" });
        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: true,
            items: [item(first)],
            showStateEvents: false,
            showSyntheticStart: true,
        });

        expect(rows.map((row) => row.kind)).toEqual(["timeline-start", "date-separator", "event"]);
        expect(rows[0]).toEqual({
            kind: "timeline-start",
            key: "timeline-start",
            scrollToken: "timeline-start",
        });
    });

    it("does not duplicate timeline-start when an SDK TimelineStart item is present", () => {
        const first = textEvent({ id: "$first" });
        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: true,
            items: [
                { type: "TimelineStart", timeline_item_id: "sdk-start" },
                item(first),
            ],
            showStateEvents: false,
            showSyntheticStart: true,
        });

        expect(rows.filter((row) => row.kind === "timeline-start")).toEqual([
            {
                kind: "timeline-start",
                key: "sdk-start",
                scrollToken: "sdk-start",
            },
        ]);
    });

    it("does not synthesize timeline-start before hitStart is reached", () => {
        const first = textEvent({ id: "$first" });
        const rows = buildMessagePanelRows({
            eventById: new Map(),
            hitStart: false,
            items: [item(first)],
            showStateEvents: false,
            showSyntheticStart: true,
        });

        expect(rows.some((row) => row.kind === "timeline-start")).toBe(false);
    });
});
