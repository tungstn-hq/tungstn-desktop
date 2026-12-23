import { describe, expect, it } from "vitest";
import type { SearchResult, TimelineEventData } from "@/core/types";
import {
    messageSearchBodyState,
    searchResultEventKey,
    searchResultToTimelineEvent,
    searchResultPresentationEvent,
    searchScope,
} from "./message-search-model";

function searchResult(overrides: Partial<SearchResult> = {}): SearchResult {
    return {
        bodyPreview: "Hello from search",
        contextAfter: [],
        contextBefore: [],
        contextPartial: false,
        eventId: "$event",
        rank: null,
        roomId: "!room:example.com",
        senderAvatarUrl: "mxc://example.com/avatar",
        senderDisplayName: "Alice",
        senderId: "@alice:example.com",
        source: "server",
        timestamp: 1234,
        ...overrides,
    };
}

describe("message search model", () => {
    it("selects the visible body state from query and request state", () => {
        expect(messageSearchBodyState({
            trimmedQuery: "a",
            loading: false,
            error: null,
            hasResults: false,
        })).toBe("empty-query");
        expect(messageSearchBodyState({
            trimmedQuery: "alice",
            loading: true,
            error: null,
            hasResults: false,
        })).toBe("loading");
        expect(messageSearchBodyState({
            trimmedQuery: "alice",
            loading: false,
            error: "Search failed",
            hasResults: false,
        })).toBe("error");
        expect(messageSearchBodyState({
            trimmedQuery: "alice",
            loading: false,
            error: null,
            hasResults: true,
        })).toBe("results");
        expect(messageSearchBodyState({
            trimmedQuery: "alice",
            loading: false,
            error: null,
            hasResults: false,
        })).toBe("no-results");
    });

    it("builds room and all-room search scopes", () => {
        expect(searchScope("room", "!room:example.com")).toEqual({
            kind: "room",
            roomId: "!room:example.com",
        });
        expect(searchScope("all", "!room:example.com")).toEqual({ kind: "all" });
    });

    it("uses a stable composite key for result hydration", () => {
        expect(searchResultEventKey("!room:example.com", "$event")).toBe("!room:example.com\u0000$event");
    });

    it("converts a search result into the fallback timeline event shape", () => {
        const event = searchResultToTimelineEvent(searchResult({
            senderDisplayName: null,
            senderId: "@fallback:example.com",
        }));

        expect(event).toMatchObject({
            event_or_transaction_id: "$event",
            remote_event_id: "$event",
            room_mention: false,
            sender_id: "@fallback:example.com",
            sender_name: "@fallback:example.com",
            status: "Synced",
        });
        expect(event.content).toEqual({
            type: "Text",
            body: "Hello from search",
            formatted_body: null,
            format: null,
        });
    });
});


describe("search result hydration authority", () => {
    const result = searchResult({ source: "local_e2ee", bodyPreview: "current body" });
    const hydrated = searchResultToTimelineEvent(result);

    it("keeps matching rich text", () => {
        const event: TimelineEventData = { ...hydrated, content: { type: "Text", body: result.bodyPreview,
            formatted_body: "<b>current body</b>", format: "org.matrix.custom.html" } };
        expect(searchResultPresentationEvent(result, event)).toBe(event);
    });

    it("preserves hydrated redactions even when an older result still contains text", () => {
        for (const event of [
            { ...hydrated, is_redacted: true },
            { ...hydrated, content: { type: "Redacted" as const } },
        ]) expect(searchResultPresentationEvent(result, event)).toBe(event);
    });

    it("keeps attachment hydration and server result behavior", () => {
        const attachment: TimelineEventData = { ...hydrated, content: { type: "File", body: "report.pdf", caption: null,
            filename: "report.pdf", formatted_caption: null, mime_type: "application/pdf", size: 123, source_json: null, url: "mxc://example.com/file" } };
        expect(searchResultPresentationEvent(result, attachment)).toBe(attachment);
        expect(searchResultPresentationEvent({ ...result, source: "server", bodyPreview: "sparse server preview" }, hydrated)).toBe(hydrated);
    });

    it("does not expose an unverified hydrated tail beyond the indexed preview", () => {
        const bodyPreview = "😀".repeat(500) + "...";
        const old = searchResultToTimelineEvent({ ...result, bodyPreview: "😀".repeat(500) + "old removed tail" });
        expect(searchResultPresentationEvent({ ...result, bodyPreview }, old).content).toMatchObject({ type: "Text", body: bodyPreview, formatted_body: null });
    });
});
