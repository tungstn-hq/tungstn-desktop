import { useCallback, type MouseEvent as ReactMouseEvent } from "react";
import { Server } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import type { TimelineEventData } from "@/core/types";
import { cn } from "@/lib/utils";
import { useUserInfoPopover } from "@/features/user-info-popover";
import { formatTimelineTime, formatTimelineTimestamp } from "../../model/timeline-format";
import type { TimelineMessageItemSharedProps } from "./message-item";
import {
    canSetFullyReadMarkerForEvent,
    canSendReadReceiptForEvent,
    colorForSender,
    formatStateType,
    timelineEventScrollTokens,
} from "./event-tile-model";
import { MessageInlineActions } from "./message-actions";
import { ReadReceiptGroup } from "./read-receipt-group";
import { SenderNameButton } from "./sender-name-button";

interface SpecialEventTileProps {
    event: TimelineEventData;
    isHighlighted: boolean;
    isOwnEvent: boolean;
    sharedProps: TimelineMessageItemSharedProps;
    showSender: boolean;
}

function useSenderClick(event: TimelineEventData, clientId: string) {
    const { open: openPopover } = useUserInfoPopover();
    return useCallback((e: ReactMouseEvent<HTMLElement>) => {
        openPopover(event.sender_id, clientId, e.currentTarget.getBoundingClientRect());
    }, [clientId, event.sender_id, openPopover]);
}

function eventTileDataAttributes(event: TimelineEventData, isOwnEvent: boolean) {
    const canSetFullyReadMarker = canSetFullyReadMarkerForEvent(event);
    const canSendReadReceipt = canSendReadReceiptForEvent(event, isOwnEvent);

    return {
        "data-scroll-tokens": timelineEventScrollTokens(event).join(","),
        "data-layout": "group",
        "data-self": isOwnEvent,
        "data-event-id": event.remote_event_id ?? event.event_or_transaction_id,
        "data-has-reply": false,
        "data-timeline-event-id": event.remote_event_id ?? event.event_or_transaction_id,
        "data-timeline-item-id": event.timeline_item_id,
        "data-timeline-remote-event-id": event.remote_event_id ?? undefined,
        "data-timeline-fully-read-marker-event": canSetFullyReadMarker ? "true" : undefined,
        "data-timeline-read-receipt-event": canSendReadReceipt ? "true" : undefined,
    };
}

function DeveloperEventInlineActions({
    event,
    sharedProps,
}: {
    event: TimelineEventData;
    sharedProps: TimelineMessageItemSharedProps;
}) {
    if (sharedProps.readOnly || !sharedProps.showStateEvents) return null;

    return (
        <MessageInlineActions
            clientId={sharedProps.clientId}
            roomId={sharedProps.roomId}
            event={event}
            visible={false}
            isPickerOpen={false}
            developerMode
            canReact={false}
            quickReactionKeys={[]}
            roomEmoticonMap={sharedProps.roomEmoticonMap}
            onToggleReaction={sharedProps.onToggleReaction}
            onReply={null}
            onEdit={null}
            onOpenPicker={sharedProps.onOpenPicker}
            onRedact={null}
            onRequestRedact={null}
            canRedact={false}
        />
    );
}

export function RedactedEventTile({
    event,
    isHighlighted,
    isOwnEvent,
    sharedProps,
    showSender,
}: SpecialEventTileProps) {
    const { t } = useTranslation();
    const name = event.sender_name || event.sender_id;
    const handleSenderClick = useSenderClick(event, sharedProps.clientId);
    const initial = name.slice(0, 1).toUpperCase();
    const avatarColor = colorForSender(event.sender_id);
    const timestamp = formatTimelineTimestamp(event.timestamp);
    const time = formatTimelineTime(event.timestamp);
    const senderTag = sharedProps.isDirectRoom
        ? null
        : (sharedProps.tagByUserId?.get(event.sender_id) ?? null);
    const receiptGutterClassName = sharedProps.threadRootId ? "pr-14" : "pr-24";
    const suppressReadReceipts = Boolean(
        event.remote_event_id && event.remote_event_id === sharedProps.unconfirmedThreadRootId,
    );

    return (
        <li
            className={cn(
                "mx_EventTile mx_EventTile_redacted group relative px-4 py-1 text-muted-foreground outline-none",
                !showSender && "mx_EventTile_continuation",
                isOwnEvent && "mx_EventTile_self",
                showSender && "mt-2",
                "hover:bg-accent/30 focus-within:bg-accent/30",
                isHighlighted && "mx_EventTile_selected message-highlight",
            )}
            tabIndex={-1}
            {...eventTileDataAttributes(event, isOwnEvent)}
        >
            <DeveloperEventInlineActions event={event} sharedProps={sharedProps} />

            {showSender ? (
                <div className="mx_EventTile_senderDetails ml-12 flex items-baseline gap-2 pb-0.5">
                    <SenderNameButton
                        clientId={sharedProps.clientId}
                        userId={event.sender_id}
                        highlighted={isHighlighted}
                        tag={senderTag}
                        onClick={handleSenderClick}
                    >
                        {name}
                    </SenderNameButton>
                    <span className="mx_MessageTimestamp shrink-0 text-xs">
                        {timestamp}
                    </span>
                </div>
            ) : null}

            <div className="mx_EventTile_avatar absolute left-4 top-1 flex h-9 w-9 items-start justify-end">
                {showSender ? (
                    <Avatar
                        size="lg"
                        userId={event.sender_id}
                        src={event.sender_avatar_url}
                        alt={name}
                        fallback={initial}
                        fallbackColor={avatarColor}
                        clientId={sharedProps.clientId}
                        className="h-9 w-9 cursor-pointer"
                        onClick={handleSenderClick}
                    />
                ) : (
                    <span
                        aria-hidden="true"
                        className="pointer-events-none origin-right scale-75 shrink-0 whitespace-nowrap pt-0.5 text-xs tabular-nums opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                    >
                        {time}
                    </span>
                )}
            </div>

            <div className="mx_EventTile_line ml-12 min-w-0" data-timeline-event-line>
                <div className={cn("mx_EventTile_body min-w-0", receiptGutterClassName)}>
                    <p className="text-xs italic">
                        {t("timeline.message.deleted", { defaultValue: "Message deleted" })}
                    </p>
                </div>
            </div>

            <div
                className="mx_ReadReceiptGroup pointer-events-none absolute right-3 bottom-1 z-10 flex items-center justify-end"
                aria-live="off"
                data-timeline-receipt-slot
            >
                <ReadReceiptGroup
                    clientId={sharedProps.clientId}
                    roomId={sharedProps.roomId}
                    threadRootId={sharedProps.threadRootId}
                    remoteEventId={event.remote_event_id}
                    senderId={event.sender_id}
                    isDirectRoom={sharedProps.isDirectRoom}
                    showReadReceipts={sharedProps.showReadReceipts ?? true}
                    suppressed={suppressReadReceipts}
                />
            </div>
        </li>
    );
}

export function StateEventTile({
    event,
    isHighlighted,
    isOwnEvent,
    sharedProps,
    showSender,
}: SpecialEventTileProps) {
    const timestamp = formatTimelineTimestamp(event.timestamp);
    const time = formatTimelineTime(event.timestamp);
    const label = event.content.type === "State" ? formatStateType(event.content.state_type) : "";
    const description = event.content.type === "State" ? event.content.description : "";

    return (
        <li
            className={cn(
                "mx_EventTile mx_EventTile_info group relative px-4 py-1 text-muted-foreground outline-none",
                !showSender && "mx_EventTile_continuation",
                showSender && "mt-2",
                "hover:bg-accent/30 focus-within:bg-accent/30",
                isHighlighted && "mx_EventTile_selected message-highlight",
            )}
            tabIndex={-1}
            {...eventTileDataAttributes(event, isOwnEvent)}
        >
            <DeveloperEventInlineActions event={event} sharedProps={sharedProps} />

            {showSender ? (
                <div className="mx_EventTile_senderDetails ml-12 flex items-baseline gap-2 pb-0.5">
                    <span className="text-sm font-semibold">{label}</span>
                    <span className="mx_MessageTimestamp shrink-0 text-xs">
                        {timestamp}
                    </span>
                </div>
            ) : null}

            <div className="mx_EventTile_avatar absolute left-4 top-1 flex h-9 w-9 items-start justify-end">
                {showSender ? (
                    <div className="flex h-9 w-9 items-center justify-center rounded-full bg-muted/70">
                        <Server className="h-4 w-4" />
                    </div>
                ) : (
                    <span
                        aria-hidden="true"
                        className="pointer-events-none origin-right scale-75 shrink-0 whitespace-nowrap pt-0.5 text-xs tabular-nums opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                    >
                        {time}
                    </span>
                )}
            </div>

            <div className="mx_EventTile_line ml-12 min-w-0" data-timeline-event-line>
                <div className="mx_EventTile_body min-w-0">
                    <p className="text-sm">{description}</p>
                </div>
            </div>
        </li>
    );
}
