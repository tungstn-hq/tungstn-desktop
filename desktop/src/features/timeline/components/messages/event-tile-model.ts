import type { TimelineEventData } from "@/core/types";
import type { TimelineMessageItemSharedProps } from "./message-item";

const AVATAR_COLORS = [
    "#6366f1", "#8b5cf6", "#ec4899", "#f43f5e",
    "#f97316", "#22c55e", "#14b8a6", "#3b82f6",
];

export function colorForSender(senderId: string): string {
    let hash = 0;
    for (let index = 0; index < senderId.length; index += 1) {
        hash = ((hash * 31) + senderId.charCodeAt(index)) >>> 0;
    }
    return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

export function formatStateType(stateType: string): string {
    const trimmed = stateType.replace(/^m\./, "").replace(/^room\./, "");
    return trimmed
        .split(".")
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ");
}

export function isErrorStatus(status: TimelineEventData["status"]): status is { Error: { message: string } } {
    return typeof status === "object" && status !== null && "Error" in status;
}

export function timelineEventScrollTokens(event: TimelineEventData): string[] {
    return Array.from(new Set([
        event.remote_event_id,
        event.event_or_transaction_id,
        event.timeline_item_id,
        event.transaction_id,
    ].filter((value): value is string => Boolean(value))));
}

export function timelineEventMatches(event: TimelineEventData, eventId: string | null): boolean {
    if (!eventId) return false;
    return timelineEventScrollTokens(event).includes(eventId);
}

export function canSetFullyReadMarkerForEvent(event: TimelineEventData): boolean {
    return event.is_remote && Boolean(event.remote_event_id);
}

export function canSendReadReceiptForEvent(event: TimelineEventData, isOwnEvent: boolean): boolean {
    return canSetFullyReadMarkerForEvent(event) && !isOwnEvent;
}

function isEditingEvent(event: TimelineEventData, sharedProps: TimelineMessageItemSharedProps): boolean {
    return Boolean(
        event.remote_event_id
        && event.content.type === "Text"
        && sharedProps.editingEventId === event.remote_event_id
        && sharedProps.onCancelEdit
        && sharedProps.onSaveEdit,
    );
}

export function sharedPropsEqualForTile(
    previous: TimelineMessageItemSharedProps,
    next: TimelineMessageItemSharedProps,
    event: TimelineEventData,
): boolean {
    const rootId = event.remote_event_id;
    const previousCard = rootId ? previous.threadCards?.get(rootId) : undefined;
    const nextCard = rootId ? next.threadCards?.get(rootId) : undefined;
    const wasEditing = isEditingEvent(event, previous);
    const isEditing = isEditingEvent(event, next);
    if (wasEditing !== isEditing) return false;

    if (
        previous.permissions !== next.permissions
        || previous.threadRootId !== next.threadRootId
        || (Boolean(event.remote_event_id && event.remote_event_id === previous.unconfirmedThreadEntryId) !== Boolean(event.remote_event_id && event.remote_event_id === next.unconfirmedThreadEntryId))
        || (Boolean(event.remote_event_id && event.remote_event_id === previous.unconfirmedThreadRootId) !== Boolean(event.remote_event_id && event.remote_event_id === next.unconfirmedThreadRootId))
        || previous.readOnly !== next.readOnly
        || previous.onOpenThread !== next.onOpenThread
        || previousCard?.count !== nextCard?.count
        || previousCard?.latest !== nextCard?.latest
        || previousCard?.hasUnread !== nextCard?.hasUnread
        || previousCard?.hasMention !== nextCard?.hasMention
        || previousCard?.context?.original !== nextCard?.context?.original
        || previousCard?.context?.rootId !== nextCard?.context?.rootId
        || previous.clientId !== next.clientId
        || previous.roomId !== next.roomId
        || previous.roomEmoticonMap !== next.roomEmoticonMap
        || previous.tagByUserId !== next.tagByUserId
        || previous.isDirectRoom !== next.isDirectRoom
        || (previous.showReadReceipts ?? true) !== (next.showReadReceipts ?? true)
        || previous.autoplayGifs !== next.autoplayGifs
        || previous.collapseImagesByDefault !== next.collapseImagesByDefault
        || previous.previewMedia !== next.previewMedia
        || previous.previewUrls !== next.previewUrls
        || (previous.autoLoadRemoteGifLinks ?? false) !== (next.autoLoadRemoteGifLinks ?? false)
        || previous.showStateEvents !== next.showStateEvents
        || previous.quickReactionKeys !== next.quickReactionKeys
        || previous.onToggleReaction !== next.onToggleReaction
        || previous.onReply !== next.onReply
        || previous.onBeginEdit !== next.onBeginEdit
        || previous.onScrollToReply !== next.onScrollToReply
        || previous.onOpenPicker !== next.onOpenPicker
        || previous.onRedact !== next.onRedact
        || previous.onRequestRedact !== next.onRequestRedact
        || previous.canRedactOthers !== next.canRedactOthers
    ) {
        return false;
    }

    if (!isEditing) return true;

    return previous.editEmojiEntries === next.editEmojiEntries
        && previous.editMembers === next.editMembers
        && previous.editMembersLoading === next.editMembersLoading
        && previous.loadEditMembers === next.loadEditMembers
        && previous.editMentionLabelMap === next.editMentionLabelMap
        && previous.onCancelEdit === next.onCancelEdit
        && previous.onSaveEdit === next.onSaveEdit;
}
