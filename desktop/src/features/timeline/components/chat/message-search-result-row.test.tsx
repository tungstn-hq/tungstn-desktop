// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { SearchResult, TimelineEventData } from "@/core/types";
import { MessageSearchBody } from "./message-search-body";
import { searchResultEventKey, searchResultToTimelineEvent } from "./message-search-model";
import { SearchResultRow } from "./message-search-result-row";

const childAction = vi.fn();
vi.mock("../messages/message-item", () => ({
    MessageItem: ({ event }: { event: TimelineEventData }) => <><span data-search-body>{event.content?.type === "Text" ? event.content.formatted_body ?? event.content.body : event.content?.type}</span><button onClick={childAction}>Sender</button><a href="#profile">Profile</a></>,
}));

it("routes Enter/Space only to the focused search row or its child action", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onOpen = vi.fn();
    const result = { timestamp: 1, senderDisplayName: "Alice", senderId: "@alice:example.com" };
    await act(async () => root.render(<SearchResultRow
        context={{ clientId: "test", roomEmoticonMap: new Map() }}
        onOpen={onOpen}
        result={result as ComponentProps<typeof SearchResultRow>["result"]}
        presentation={{ event: {} as ComponentProps<typeof SearchResultRow>["presentation"]["event"], roomName: "Test", showRoom: false }}
    />));
    try {
        const row = container.querySelector<HTMLElement>('[role="button"]')!;
        for (const key of ["Enter", " "]) {
            row.focus();
            await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
            for (const child of row.querySelectorAll<HTMLElement>("button, a")) {
                child.focus();
                const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
                await act(async () => child.dispatchEvent(event));
                expect(event.defaultPrevented).toBe(false);
            }
        }
        await act(async () => row.querySelector("button")!.click());
        expect(childAction).toHaveBeenCalledOnce();
        expect(onOpen).toHaveBeenCalledTimes(2);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});


it("keeps current local search text when a delayed hydration returns the original message", async () => {
    const result: SearchResult = {
        bodyPreview: "Search fixture A1 edited", contextAfter: [], contextBefore: [], contextPartial: false,
        eventId: "$a1", rank: null, roomId: "!room:example.com", senderAvatarUrl: null,
        senderDisplayName: "Alice", senderId: "@alice:example.com", source: "local_e2ee", timestamp: 1,
    };
    const stale = searchResultToTimelineEvent({ ...result, bodyPreview: "Search fixture A1" });
    stale.content = { type: "Text", body: "Search fixture A1", format: "org.matrix.custom.html", formatted_body: "<b>Search fixture A1</b>" };
    const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
    const render = (hydratedEvents: Map<string, TimelineEventData>) => <MessageSearchBody
        bodyState="results" error={null} results={[result]} onOpenResult={() => {}}
        resultContext={{ clientId: "test", currentRoomId: result.roomId, hydratedEvents, mode: "room", roomEmoticonMap: new Map(), roomsById: new Map() }}
        pagination={{ end: 1, start: 1, page: 0, hasNextPage: false, hasPreviousPage: false, loadingMore: false, visible: false, onNextPage: () => {}, onPreviousPage: () => {} }}
    />;
    try {
        await act(async () => root.render(render(new Map())));
        expect(container.querySelector("[data-search-body]")?.textContent).toBe(result.bodyPreview);
        await act(async () => root.render(render(new Map([[searchResultEventKey(result.roomId, result.eventId), stale]]))));
        expect(container.querySelector("[data-search-body]")?.textContent).toBe(result.bodyPreview);
        expect(container.textContent).not.toContain("<b>");
    } finally { await act(async () => root.unmount()); container.remove(); }
});
