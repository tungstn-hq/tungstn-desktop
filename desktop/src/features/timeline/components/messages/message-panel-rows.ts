import type { TimelineEventData, TimelineItemData } from "@/core/types";
import type { ReplyPreviewEvent } from "@/features/timeline/model/reply-preview-event";
import type { TimelineWindowRow } from "@/features/timeline/state/timeline-window-controller";
import { SKELETON_ITEMS, type ListItem } from "./skeleton-item";
import { isHiddenRtcTimelineFallback } from "./rtc-notification";

const CONTINUATION_MAX_INTERVAL_MS = 5 * 60 * 1000;

interface SenderDisplayCacheEntry {
    signature: string;
    showSender: boolean;
}

export type SenderDisplayCache = Map<string, SenderDisplayCacheEntry>;

export type MessagePanelRow =
    | { kind: "date-separator"; key: string; timestamp: number; scrollToken: string; readMarkerId?: string }
    | { kind: "read-marker"; key: string }
    | { kind: "timeline-start"; key: string; scrollToken: string }
    | {
        kind: "event";
        key: string;
        event: TimelineEventData;
        repliedToEvent: ReplyPreviewEvent | null;
        showSender: boolean;
    };

type DateDividerItem = Extract<TimelineItemData, { type: "DateDivider" }>;

function isMessageLike(event: TimelineEventData): boolean {
    switch (event.content.type) {
        case "Text":
        case "Notice":
        case "Emote":
        case "Image":
        case "Video":
        case "File":
        case "Audio":
        case "Location":
        case "Sticker":
        case "RtcNotification":
        case "RtcDecline":
        case "Encrypted":
        case "Unknown":
            return true;
        case "State":
        case "Redacted":
            return false;
    }
}

function shouldShowEvent(
    event: TimelineEventData,
    showStateEvents: boolean,
    ignoredUserIds?: ReadonlySet<string>,
): boolean {
    if (event.content.type === "State" && !showStateEvents) return false;
    if (event.content.type !== "State" && ignoredUserIds?.has(event.sender_id)) return false;
    return true;
}

export function shouldIncludeEvent(
    _items: TimelineItemData[],
    event: TimelineEventData,
    _eventIndex: number,
    showStateEvents: boolean,
    ignoredUserIds?: ReadonlySet<string>,
): boolean {
    if (!shouldShowEvent(event, showStateEvents, ignoredUserIds)) return false;
    return !isHiddenRtcTimelineFallback(event);
}

function sameDay(left: number, right: number): boolean {
    const leftDate = new Date(left);
    const rightDate = new Date(right);
    return leftDate.getFullYear() === rightDate.getFullYear()
        && leftDate.getMonth() === rightDate.getMonth()
        && leftDate.getDate() === rightDate.getDate();
}

function shouldFormContinuation(previous: TimelineEventData | null, event: TimelineEventData): boolean {
    if (!previous) return false;
    if (event.reply_to_event_id) return false;
    if (!isMessageLike(previous) || !isMessageLike(event)) return false;
    if (event.timestamp - previous.timestamp > CONTINUATION_MAX_INTERVAL_MS) return false;
    if (previous.sender_id !== event.sender_id) return false;
    if (previous.sender_name !== event.sender_name) return false;
    if (previous.sender_avatar_url !== event.sender_avatar_url) return false;
    return true;
}

function senderDisplaySignature(event: TimelineEventData): string {
    return [
        event.sender_id,
        event.sender_name,
        event.sender_avatar_url ?? "",
        event.timestamp,
        event.content.type,
        event.reply_to_event_id ?? "",
    ].join("\\u0000");
}

function stableShowSender(
    event: TimelineEventData,
    showSender: boolean,
    senderDisplayCache?: SenderDisplayCache,
): boolean {
    if (!senderDisplayCache) return showSender;

    const signature = senderDisplaySignature(event);
    const cached = senderDisplayCache.get(event.timeline_item_id);
    if (cached?.signature === signature) {
        const stable = cached.showSender || showSender;
        if (stable !== cached.showSender) {
            senderDisplayCache.set(event.timeline_item_id, { signature, showSender: stable });
        }
        return stable;
    }

    senderDisplayCache.set(event.timeline_item_id, { signature, showSender });
    return showSender;
}

function eventReplyTarget(
    event: TimelineEventData,
    eventById: Map<string, TimelineEventData>,
): ReplyPreviewEvent | null {
    if (event.reply_details?.state === "Ready") return event.reply_details.event;
    if (!event.reply_to_event_id) return null;
    return eventById.get(event.reply_to_event_id) ?? null;
}

export function buildMessagePanelRows({
    eventById,
    hitStart,
    ignoredUserIds,
    items,
    senderDisplayCache,
    showReadMarkers = true,
    showStateEvents,
    showSyntheticStart = false,
}: {
    eventById: Map<string, TimelineEventData>;
    hitStart: boolean;
    ignoredUserIds?: ReadonlySet<string>;
    items: TimelineItemData[];
    senderDisplayCache?: SenderDisplayCache;
    showReadMarkers?: boolean;
    showStateEvents: boolean;
    showSyntheticStart?: boolean;
}): MessagePanelRow[] {
    const rows: MessagePanelRow[] = [];
    let hasTimelineStart = false;
    let previousShownEvent: TimelineEventData | null = null;
    let pendingDate: DateDividerItem | null = null;
    let pendingReadMarkerId: string | undefined;

    for (const [index, item] of items.entries()) {
        if (item.type === "DateDivider") {
            pendingDate = item;
            continue;
        }

        if (item.type === "ReadMarker") {
            if (showReadMarkers) pendingReadMarkerId = item.timeline_item_id;
            continue;
        }

        if (item.type === "TimelineStart") {
            hasTimelineStart = true;
            rows.push({
                kind: "timeline-start",
                key: item.timeline_item_id,
                scrollToken: item.timeline_item_id,
            });
            continue;
        }

        const event = item.event;
        if (!shouldIncludeEvent(items, event, index, showStateEvents, ignoredUserIds)) continue;

        // Resolve both boundaries against the same visible event. SDK dividers
        // for intervening filtered days must not label this event.
        const startsDay = previousShownEvent
            ? !sameDay(previousShownEvent.timestamp, event.timestamp)
            : hitStart || pendingDate !== null;
        if (startsDay) {
            const token = pendingDate && sameDay(pendingDate.timestamp, event.timestamp)
                ? pendingDate.timeline_item_id
                : `date:${event.timeline_item_id}`;
            rows.push({
                kind: "date-separator",
                key: token,
                scrollToken: token,
                timestamp: event.timestamp,
                readMarkerId: pendingReadMarkerId,
            });
        } else if (pendingReadMarkerId !== undefined) {
            rows.push({ kind: "read-marker", key: pendingReadMarkerId });
        }
        pendingDate = null;
        pendingReadMarkerId = undefined;

        const continuation = !startsDay && shouldFormContinuation(previousShownEvent, event);
        rows.push({
            kind: "event",
            key: event.transaction_id ?? event.remote_event_id ?? event.timeline_item_id,
            event,
            repliedToEvent: eventReplyTarget(event, eventById),
            showSender: stableShowSender(
                event,
                event.content.type === "State" || !continuation,
                senderDisplayCache,
            ),
        });
        previousShownEvent = event;
    }

    if (showSyntheticStart && hitStart && !hasTimelineStart) {
        rows.unshift({
            kind: "timeline-start",
            key: "timeline-start",
            scrollToken: "timeline-start",
        });
    }

    return rows;
}

export function buildMessageListBaseItems({
    items,
    ignoredUserIds,
    windowRows,
    showSkeletons,
    showStateEvents,
}: {
    items: TimelineItemData[];
    ignoredUserIds?: ReadonlySet<string>;
    windowRows?: TimelineWindowRow[];
    showSkeletons: boolean;
    showStateEvents: boolean;
}): ListItem[] {
    if (showSkeletons) return SKELETON_ITEMS;
    const eventIndexById = new Map<string, number>();
    for (const [index, item] of items.entries()) {
        if (item.type === "Event") eventIndexById.set(item.event.timeline_item_id, index);
    }

    if (windowRows) {
        return windowRows.flatMap((row): ListItem[] => {
            if (row.kind === "skeleton-range") return [{ kind: "skeleton-range", range: row.range }];
            const item = row.item;
            if (item.type === "Event") {
                const index = eventIndexById.get(item.event.timeline_item_id) ?? -1;
                return shouldIncludeEvent(items, item.event, index, showStateEvents, ignoredUserIds)
                    ? [{ kind: "event", event: item.event }]
                    : [];
            }
            return [{ kind: "virtual", item }];
        });
    }

    return items.flatMap((item, index): ListItem[] => {
        if (item.type === "Event") {
            return shouldIncludeEvent(items, item.event, index, showStateEvents, ignoredUserIds)
                ? [{ kind: "event", event: item.event }]
                : [];
        }
        return [{ kind: "virtual", item }];
    });
}
