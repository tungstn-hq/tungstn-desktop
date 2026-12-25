// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TimelineItemData } from "@/core/types";
import { dateDivider, item, textEvent } from "./message-panel-test-utils";
import { projectTimelineReadMarker } from "./timeline-read-marker";
import { useTimelineReadMarker } from "./use-timeline-read-marker";

const read = item(textEvent({ id: "$read" }));
const unread = item(textEvent({ id: "$unread" }));
const latest = item(textEvent({ id: "$latest" }));
const marker: TimelineItemData = { type: "ReadMarker", timeline_item_id: "sdk-marker" };
const openingItems = [read, marker, unread, latest];
type Options = Parameters<typeof useTimelineReadMarker>[0];

describe("unread divider for a room visit", () => {
    let container: HTMLDivElement;
    let root: Root;
    let dismiss: () => void;
    let options: Options;
    let renderedItems: TimelineItemData[];

    function Harness({ renderItems, ...props }: Options & { renderItems?: TimelineItemData[] }) {
        const { readMarker, dismissReadMarker } = useTimelineReadMarker(props);
        dismiss = dismissReadMarker;
        renderedItems = projectTimelineReadMarker(renderItems ?? props.items, readMarker);
        return null;
    }

    function render(changes: Partial<Options> = {}, renderItems?: TimelineItemData[]) {
        options = { ...options, ...changes };
        act(() => root.render(<StrictMode><Harness {...options} renderItems={renderItems} /></StrictMode>));
    }

    function rowIds() {
        return renderedItems.map((item) => item.type === "Event" ? item.event.event_or_transaction_id : item.timeline_item_id);
    }

    beforeEach(() => {
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
        options = { clientId: "client", roomId: "room-a", items: openingItems, ready: true, isWindowFocused: true };
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
    });

    it("keeps the original boundary when focused read progress moves and removes the SDK marker", () => {
        render();
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$unread", "$latest"]);
        render({ items: [read, unread, marker, latest] });
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$unread", "$latest"]);
        render({ items: [read, unread, latest] });
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$unread", "$latest"]);
        render({ isWindowFocused: false });
        render({ isWindowFocused: true });
        expect(rowIds()).toContain("sdk-marker");
    });

    it("remembers a boundary outside the rendered window and restores it when scrolling back", () => {
        render({}, [latest]);
        expect(rowIds()).toEqual(["$latest"]);
        render({ items: [latest] });
        expect(rowIds()).toEqual(["$latest"]);
        render({ items: [read, unread, latest] });
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$unread", "$latest"]);
    });

    it("anchors by event identity across timeline refreshes and history/live transitions", () => {
        render();
        render({ ready: false, items: [] });
        const refreshedUnread = item({ ...textEvent({ id: "$unread" }), timeline_item_id: "new-sdk-id" });
        render({ ready: true, items: [refreshedUnread, latest] });
        expect(rowIds()).toEqual(["sdk-marker", "$unread", "$latest"]);
    });

    it("falls back to the preceding event if the following event is removed", () => {
        render();
        render({ items: [read, latest] });
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$latest"]);
    });

    it("keeps day separators ahead of the remembered unread boundary", () => {
        render();
        render({ items: [read, dateDivider("next-day", 0), unread, latest] });
        expect(rowIds()).toEqual(["$read", "next-day", "sdk-marker", "$unread", "$latest"]);
    });

    it("waits for a fresh open snapshot instead of restoring a cached marker on re-entry", () => {
        render();
        render({ items: [read, unread, latest] });
        render({ roomId: "room-b", items: [] });
        render({ roomId: "room-a", ready: false, items: openingItems });
        expect(rowIds()).not.toContain("sdk-marker");
        render({ ready: true, items: [read, unread, latest] });
        expect(rowIds()).not.toContain("sdk-marker");
    });

    it("uses the remaining unread boundary when returning before catching up", () => {
        render();
        render({ roomId: "room-b", items: [] });
        render({ roomId: "room-a", items: [read, unread, marker, latest] });
        expect(rowIds()).toEqual(["$read", "$unread", "sdk-marker", "$latest"]);
    });

    it("clears on sending and does not resurrect a stale or advancing SDK marker", () => {
        render();
        act(() => dismiss());
        expect(rowIds()).not.toContain("sdk-marker");
        render({ items: [...openingItems] });
        render({ items: [read, unread, marker, latest] });
        expect(rowIds()).not.toContain("sdk-marker");
        render({ items: [read, unread, latest] });
        expect(rowIds()).not.toContain("sdk-marker");
    });

    it("ignores completion of a send from an earlier room visit", () => {
        render();
        const dismissEarlierVisit = dismiss;
        render({ roomId: "room-b" });
        act(() => dismissEarlierVisit());
        expect(rowIds()).toContain("sdk-marker");
        render({ roomId: "room-a" });
        act(() => dismissEarlierVisit());
        expect(rowIds()).toContain("sdk-marker");
    });

    it("resets for a different account viewing the same room", () => {
        render();
        const dismissEarlierAccount = dismiss;
        render({ clientId: "other-client", items: [read, unread, marker, latest] });
        act(() => dismissEarlierAccount());
        expect(rowIds()).toEqual(["$read", "$unread", "sdk-marker", "$latest"]);
    });

    it("does not create a divider for incoming messages in a focused window", () => {
        render({ items: [read] });
        render({ items: [read, marker, unread] });
        expect(rowIds()).toEqual(["$read", "$unread"]);
        render({ items: [read, marker, unread, latest] });
        render({ isWindowFocused: false });
        render({ isWindowFocused: true });
        expect(rowIds()).toEqual(["$read", "$unread", "$latest"]);
    });

    it("captures an unread boundary discovered by backward pagination while focused", () => {
        render({ items: [latest] });
        render({ items: openingItems });
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$unread", "$latest"]);
    });

    it("keeps new unreads received in the background when the window regains focus", () => {
        render({ items: [read], isWindowFocused: false });
        render({ items: [read, marker, unread] });
        render({ isWindowFocused: true, items: [read, unread] });
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$unread"]);
    });

    it("allows a new boundary for later background messages after sending", () => {
        render();
        act(() => dismiss());
        render({ items: [read, unread, latest] });
        const incoming = item(textEvent({ id: "$incoming" }));
        render({ isWindowFocused: false, items: [read, unread, latest, marker, incoming] });
        expect(rowIds()).toEqual(["$read", "$unread", "$latest", "sdk-marker", "$incoming"]);
    });

    it("keeps NEW divider pinned on local m.fully_read sync echo while reconciling external multi-device updates", () => {
        const localSent = new Set<string>(["$latest"]);
        render({
            fullyReadEventId: "$read",
            isLocalFullyRead: (id) => localSent.has(id),
        });
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$unread", "$latest"]);

        // Echo of a locally sent m.fully_read MUST NOT clear or shift the pinned divider.
        render({
            fullyReadEventId: "$latest",
            items: [read, unread, latest],
            isLocalFullyRead: (id) => localSent.has(id),
        });
        expect(rowIds()).toEqual(["$read", "sdk-marker", "$unread", "$latest"]);

        // External device advances m.fully_read partially to $unread -> moves divider to before $latest.
        render({
            fullyReadEventId: "$unread",
            items: [read, unread, latest],
            isLocalFullyRead: () => false,
        });
        expect(rowIds()).toEqual(["$read", "$unread", "sync-read-marker:$unread", "$latest"]);

        // External device advances m.fully_read to $latest (caught up) -> clears divider immediately.
        render({
            fullyReadEventId: "$latest",
            items: [read, unread, latest],
            isLocalFullyRead: () => false,
        });
        expect(rowIds()).toEqual(["$read", "$unread", "$latest"]);

        // External device moves m.fully_read backwards to $read inside the loaded window -> projects NEW at $read.
        render({
            fullyReadEventId: "$read",
            items: [read, unread, latest],
            isLocalFullyRead: () => false,
        });
        expect(rowIds()).toEqual(["$read", "sync-read-marker:$read", "$unread", "$latest"]);

        // External device moves m.fully_read to an off-window event -> clears stale in-window divider.
        render({
            fullyReadEventId: "$off-window",
            items: [read, unread, latest],
            isLocalFullyRead: () => false,
        });
        expect(rowIds()).toEqual(["$read", "$unread", "$latest"]);
    });

    it("does not project NEW above local echoes, own messages, hidden State events, or ignored users on external RoomReadMarkerUpdated", () => {
        const ownEcho = item({
            ...textEvent({ id: "$echo", senderId: "@me:example.org" }),
            is_remote: false,
            remote_event_id: null,
        });
        const ownRemote = item(textEvent({ id: "$own", senderId: "@me:example.org" }));
        const hiddenState = item({
            ...textEvent({ id: "$state", senderId: "@admin:example.org" }),
            content: { type: "State", state_type: "m.room.member", description: "Joined" },
        });
        const ignoredMsg = item(textEvent({ id: "$ignored", senderId: "@troll:example.org" }));
        const peerMsg = item(textEvent({ id: "$peer", senderId: "@alice:example.org" }));
        const ignoredUserIds = new Set(["@troll:example.org"]);

        render({
            items: [read, ownEcho, ownRemote, hiddenState, ignoredMsg],
            fullyReadEventId: "$initial",
            ownUserId: "@me:example.org",
            showStateEvents: false,
            ignoredUserIds,
        });

        // External sync sets m.fully_read to $read, followed only by local echo / own / hidden State / ignored user -> NO divider!
        render({
            fullyReadEventId: "$read",
            isLocalFullyRead: () => false,
        });
        expect(rowIds()).toEqual(["$read", "$echo", "$own", "$state", "$ignored"]);

        // When a visible remote peer event follows those skipped items, NEW anchors directly above $peer.
        render({
            items: [read, ownEcho, ownRemote, hiddenState, ignoredMsg, peerMsg],
            fullyReadEventId: "$other",
            isLocalFullyRead: () => false,
        });
        render({
            fullyReadEventId: "$read",
            isLocalFullyRead: () => false,
        });
        expect(rowIds()).toEqual([
            "$read",
            "$echo",
            "$own",
            "$state",
            "$ignored",
            "sync-read-marker:$read",
            "$peer",
        ]);
    });
});
