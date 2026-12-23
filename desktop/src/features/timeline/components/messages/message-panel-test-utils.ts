import type { TimelineEventData, TimelineItemData } from "@/core/types";

export function textEvent(params: {
    id: string;
    senderId?: string;
    senderName?: string;
    timestamp?: number;
    remoteEventId?: string | null;
    transactionId?: string | null;
    replyToEventId?: string | null;
    replyDetails?: TimelineEventData["reply_details"];
    contentType?: "Text" | "State" | "Redacted";
}): TimelineEventData {
    const contentType = params.contentType ?? "Text";
    return {
        timeline_item_id: params.id,
        event_or_transaction_id: params.remoteEventId ?? params.transactionId ?? params.id,
        remote_event_id: params.remoteEventId === undefined ? params.id : params.remoteEventId,
        transaction_id: params.transactionId ?? null,
        is_remote: params.transactionId === undefined,
        local_send_state: null,
        sender_id: params.senderId ?? "@alice:example.com",
        sender_name: params.senderName ?? "Alice",
        sender_avatar_url: null,
        timestamp: params.timestamp ?? 1_700_000_000_000,
        content: contentType === "Text"
            ? { type: "Text", body: params.id, formatted_body: null, format: null }
            : contentType === "State"
                ? { type: "State", state_type: "m.room.topic", description: "Topic changed" }
                : { type: "Redacted" },
        status: "Synced",
        is_edited: false,
        reactions: [],
        reply_to_event_id: params.replyToEventId ?? null,
        reply_details: params.replyDetails ?? null,
        is_redacted: contentType === "Redacted",
        mentioned_user_ids: [],
        room_mention: false,
        raw_json: null,
    };
}

export function item(event: TimelineEventData): TimelineItemData {
    return { type: "Event", event };
}

export function dateDivider(id: string, timestamp: number): TimelineItemData {
    return { type: "DateDivider", timeline_item_id: id, timestamp };
}
