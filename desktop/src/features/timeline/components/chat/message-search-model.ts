import type { SearchResult, SearchScope, TimelineEventData } from "@/core/types";

export type MessageSearchMode = "room" | "all";

export const SEARCH_RESULT_PAGE_SIZE = 50;

export type MessageSearchBodyState =
    | "empty-query"
    | "loading"
    | "error"
    | "results"
    | "no-results";

export function messageSearchBodyState({
    trimmedQuery,
    loading,
    error,
    hasResults,
}: {
    trimmedQuery: string;
    loading: boolean;
    error: string | null;
    hasResults: boolean;
}): MessageSearchBodyState {
    if (trimmedQuery.length < 2) return "empty-query";
    if (loading) return "loading";
    if (error) return "error";
    if (hasResults) return "results";
    return "no-results";
}

export function searchResultEventKey(roomId: string, eventId: string): string {
    return `${roomId}\u0000${eventId}`;
}

export function searchScope(mode: MessageSearchMode, roomId: string): SearchScope {
    return mode === "room" ? { kind: "room", roomId } : { kind: "all" };
}

export function searchResultPresentationEvent(result: SearchResult, hydrated?: TimelineEventData): TimelineEventData {
    // Cache-first hydration can return the original event while the local index
    // already contains its edit. Without a shared content version, conflicting
    // text (including formatting and any tail beyond the preview) is unverified.
    // Keep redaction and attachment hydration authoritative.
    if (hydrated && (result.source !== "local_e2ee" || hydrated.is_redacted
        || hydrated.content.type !== "Text" || hydrated.content.body === result.bodyPreview)) return hydrated;
    return searchResultToTimelineEvent(result);
}

export function searchResultToTimelineEvent(result: SearchResult): TimelineEventData {
    return {
        timeline_item_id: `search:${result.roomId}:${result.eventId}`,
        event_or_transaction_id: result.eventId,
        remote_event_id: result.eventId,
        transaction_id: null,
        is_remote: true,
        local_send_state: null,
        sender_id: result.senderId,
        sender_name: result.senderDisplayName ?? result.senderId,
        sender_avatar_url: result.senderAvatarUrl,
        timestamp: result.timestamp,
        content: {
            type: "Text",
            body: result.bodyPreview,
            formatted_body: null,
            format: null,
        },
        status: "Synced",
        is_edited: false,
        reactions: [],
        reply_to_event_id: null,
        reply_details: null,
        is_redacted: false,
        mentioned_user_ids: [],
        room_mention: false,
        raw_json: null,
    };
}
