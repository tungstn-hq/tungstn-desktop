import {
    memo,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type FocusEvent as ReactFocusEvent,
    type MouseEvent as ReactMouseEvent,
} from "react";
import type { TimelineEventData } from "@/core/types";
import type { ReplyPreviewEvent } from "@/features/timeline/model/reply-preview-event";
import { Avatar } from "@/components/ui/avatar";
import { ThreadCard } from "./thread-card";
import connectorStyles from "./timeline-connectors.module.css";
import { cn } from "@/lib/utils";
import { useClientStore } from "@/stores/client-store";
import { useUserInfoPopover } from "@/features/user-info-popover";
import { SELF_MENTION_ROW_CLASS } from "../../rich-text/mention-styles";
import { formatTimelineTime, formatTimelineTimestamp } from "../../model/timeline-format";
import { canEditTimelineTextEvent } from "../../model/edit-eligibility";
import { MessageContent } from "./message-content";
import { resolveEventDisplayTimestamp } from "./rtc-notification";
import {
    getTimelineMessageContentPreview,
    MessageInlineActions,
    ReactionPills,
    ReplyPreview,
} from "./message-actions";
import type { TimelineMessageItemSharedProps } from "./message-item";
import { InlineMessageEditComposer } from "./inline-message-edit-composer";
import { SenderNameButton } from "./sender-name-button";
import {
    canSetFullyReadMarkerForEvent,
    canSendReadReceiptForEvent,
    colorForSender,
    isErrorStatus,
    sharedPropsEqualForTile,
    timelineEventScrollTokens,
} from "./event-tile-model";
import { StateEventTile, RedactedEventTile } from "./event-tile-special";
import { StatusIcon } from "./event-tile-status";
import { EventTileDeliveryNotice } from "./event-tile-delivery";
import { useLocalEchoActions } from "./use-local-echo-actions";
import { TIMELINE_ITEM_ROW_CLASS, TimelineItemLayout } from "./timeline-item-layout";
import { AnimatedImagePlaybackHoverProvider } from "../../renderers/media/animated-image-playback-context";
import { ReadReceiptGroup } from "./read-receipt-group";

const EMPTY_MENTION_LABEL_MAP = new Map<string, string>();

export { timelineEventMatches, timelineEventScrollTokens } from "./event-tile-model";

interface EventTileProps {
    event: TimelineEventData;
    isHighlighted: boolean;
    isPickerOpen: boolean;
    repliedToEvent: ReplyPreviewEvent | null;
    sharedProps: TimelineMessageItemSharedProps;
    showSender: boolean;
}

function EventTileComponent({
    event,
    isHighlighted,
    isPickerOpen,
    repliedToEvent,
    sharedProps,
    showSender: groupStart,
}: EventTileProps) {
    const selfUserId = useClientStore((s) => s.myProfile?.user_id ?? null);
    const { open: openPopover } = useUserInfoPopover();
    const [actionsHoverMounted, setActionsHoverMounted] = useState(false);
    const [actionsFocused, setActionsFocused] = useState(false);
    const pointerFocusRef = useRef(false);
    const wasEditingRef = useRef(false);

    const scrollTokens = useMemo(() => timelineEventScrollTokens(event), [event]);
    const matrixEventId = event.remote_event_id;
    const cardSummary = matrixEventId ? sharedProps.threadCards?.get(matrixEventId) : undefined;
    const context = cardSummary?.context;
    const name = event.sender_name || event.sender_id;
    const initial = name.slice(0, 1).toUpperCase();
    const avatarColor = useMemo(() => colorForSender(event.sender_id), [event.sender_id]);
    const eventTimestampMs = resolveEventDisplayTimestamp(event);
    const timestamp = useMemo(() => formatTimelineTimestamp(eventTimestampMs), [eventTimestampMs]);
    const time = useMemo(() => formatTimelineTime(eventTimestampMs), [eventTimestampMs]);
    const threadRootId = context?.rootId ?? (cardSummary ? matrixEventId : event.thread_root_event_id);
    const composeRoot = event.is_remote && matrixEventId && sharedProps.onOpenThread
        && ["Text", "Emote", "Image", "Video", "Audio", "File", "Location"].includes(event.content.type)
        ? threadRootId ?? matrixEventId : undefined;
    const roomActions = !sharedProps.readOnly;
    const threadReply = Boolean(sharedProps.threadRootId && event.thread_root_event_id === sharedProps.threadRootId
        && matrixEventId !== sharedProps.threadRootId && matrixEventId !== sharedProps.unconfirmedThreadEntryId && ["Text", "Notice", "Emote", "Image", "Video", "Audio", "File", "Location"].includes(event.content.type));
    const actionable = (roomActions || threadReply) && event.is_remote && Boolean(matrixEventId) && !event.is_redacted;
    const permissions = sharedProps.permissions;
    const canPost = permissions === undefined ? roomActions : Boolean(permissions?.can_send_message);
    const canAddReaction = actionable && (permissions === undefined ? roomActions : Boolean(permissions?.can_react));
    const canRemoveReaction = actionable && (permissions === undefined ? roomActions : Boolean(permissions?.can_redact_own));
    const composeReply = event.thread_root_event_id || !roomActions ? event : null;
    const onOpenThread = sharedProps.onOpenThread;
    const threadAction = canPost && composeRoot && onOpenThread ? {
        start: roomActions && !threadRootId,
        open: (trigger: HTMLButtonElement) => onOpenThread(composeRoot, trigger, { reply: composeReply }),
    } : undefined;
    const undelivered = isErrorStatus(event.status);
    const isOwnEvent = event.sender_id === selfUserId;
    const isSelfMention = Boolean(selfUserId && event.mentioned_user_ids.includes(selfUserId));
    const canSetFullyReadMarker = canSetFullyReadMarkerForEvent(event);
    const canSendReadReceipt = canSendReadReceiptForEvent(event, isOwnEvent);
    const canEdit = actionable && canPost && canEditTimelineTextEvent(event, selfUserId);
    const canShowMatrixActions = ![
        "State",
        "Redacted",
        "RtcNotification",
        "RtcDecline",
    ].includes(event.content.type);
    const isEditing = Boolean(
        matrixEventId
        && event.content.type === "Text"
        && sharedProps.editingEventId === matrixEventId
        && sharedProps.onCancelEdit
        && sharedProps.onSaveEdit,
    );
    const developerMode = sharedProps.showStateEvents;
    const canShowActions = canShowMatrixActions || developerMode;
    const canPin = actionable && canShowMatrixActions && Boolean(permissions?.can_pin_events);
    const actionsPinned =
        canShowActions && !isEditing && (actionsFocused || (canShowMatrixActions && isPickerOpen));
    const actionsMounted = canShowActions && !isEditing && (actionsHoverMounted || actionsPinned);
    const localEchoActions = useLocalEchoActions({
        clientId: sharedProps.clientId,
        event,
        isOwnEvent,
        roomId: sharedProps.roomId,
        undelivered,
    });
    const hasReplyPreview = Boolean(event.reply_to_event_id && sharedProps.onScrollToReply && repliedToEvent);
    const hasThreadCard = roomActions && Boolean(threadRootId && (cardSummary || onOpenThread)) && !isEditing;
    const showSender = groupStart || hasThreadCard || hasReplyPreview;

    useEffect(() => {
        if (wasEditingRef.current && !isEditing) {
            pointerFocusRef.current = false;
            setActionsHoverMounted(false);
            setActionsFocused(false);
        }
        wasEditingRef.current = isEditing;
    }, [isEditing]);

    const handleMouseOver = useCallback((e: ReactMouseEvent<HTMLLIElement>) => {
        if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
        setActionsHoverMounted(true);
    }, []);

    const handleMouseLeave = useCallback(() => {
        setActionsHoverMounted(false);
    }, []);

    const handleMouseOut = useCallback((e: ReactMouseEvent<HTMLLIElement>) => {
        if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
        const nextTarget = e.relatedTarget;
        if (nextTarget instanceof Node && !e.currentTarget.contains(nextTarget)) {
            setActionsHoverMounted(false);
        }
    }, []);

    const handlePointerDownCapture = useCallback(() => {
        pointerFocusRef.current = true;
    }, []);

    const handlePointerFocusEndCapture = useCallback(() => {
        pointerFocusRef.current = false;
    }, []);

    const handleFocusCapture = useCallback((e: ReactFocusEvent<HTMLElement>) => {
        if (pointerFocusRef.current || e.target === e.currentTarget || !e.currentTarget.contains(e.target)) {
            setActionsFocused(false);
            return;
        }
        setActionsFocused(true);
    }, []);

    const handleBlurCapture = useCallback((e: ReactFocusEvent<HTMLElement>) => {
        const nextTarget = e.relatedTarget;
        if (nextTarget instanceof Node && e.currentTarget.contains(nextTarget)) return;
        setActionsFocused(false);
    }, []);

    const handleSenderClick = useCallback((e: ReactMouseEvent<HTMLElement>) => {
        openPopover(event.sender_id, sharedProps.clientId, e.currentTarget.getBoundingClientRect());
    }, [event.sender_id, openPopover, sharedProps.clientId]);

    const handleReply = useCallback(() => {
        sharedProps.onReply(event);
    }, [event, sharedProps]);

    const handleEdit = useCallback(() => {
        if (canEdit) sharedProps.onBeginEdit(event);
    }, [canEdit, event, sharedProps]);

    const handleScrollToReply = useCallback(() => {
        if (event.reply_to_event_id) {
            sharedProps.onScrollToReply?.(event.reply_to_event_id);
        }
    }, [event.reply_to_event_id, sharedProps]);

    const handleRedact = useCallback(() => {
        if (matrixEventId) sharedProps.onRedact(matrixEventId);
    }, [matrixEventId, sharedProps]);

    const handleRequestRedact = useCallback((trigger: HTMLButtonElement) => {
        if (!matrixEventId) return;
        sharedProps.onRequestRedact({
            eventId: matrixEventId,
            own: isOwnEvent,
            trigger,
            senderName: name,
            preview: getTimelineMessageContentPreview(event.content),
        });
    }, [event.content, isOwnEvent, matrixEventId, name, sharedProps]);

    if (event.content.type === "Redacted") {
        return (
            <RedactedEventTile
                event={event}
                isHighlighted={isHighlighted}
                isOwnEvent={isOwnEvent}
                sharedProps={sharedProps}
                showSender={showSender}
            />
        );
    }

    if (event.content.type === "State") {
        return (
            <StateEventTile
                event={event}
                isHighlighted={isHighlighted}
                isOwnEvent={isOwnEvent}
                sharedProps={sharedProps}
                showSender={showSender}
            />
        );
    }

    let rowStateClassName = "hover:bg-accent/30";
    if (isSelfMention) rowStateClassName = SELF_MENTION_ROW_CLASS;
    else if (isEditing) rowStateClassName = "bg-accent/35";
    else if (actionsPinned) rowStateClassName = "bg-accent/30";

    let receiptGutterClassName: string | undefined;
    if (!isEditing) {
        receiptGutterClassName = sharedProps.threadRootId ? "pr-14" : "pr-24";
    }
    const suppressReadReceipts = Boolean(
        matrixEventId && matrixEventId === sharedProps.unconfirmedThreadRootId,
    );

    return (
        <li
            className={cn(
                "mx_EventTile group outline-none",
                TIMELINE_ITEM_ROW_CLASS,
                (hasThreadCard || hasReplyPreview) && connectorStyles.connected,
                !showSender && "mx_EventTile_continuation",
                isOwnEvent && "mx_EventTile_self",
                showSender && "mt-1",
                rowStateClassName,
                isHighlighted && "mx_EventTile_selected message-highlight",
            )}
            tabIndex={-1}
            data-scroll-tokens={scrollTokens.join(",")}
            data-layout="group"
            data-thread-card-root={hasThreadCard || undefined}
            data-timeline-thread-root-id={threadRootId ?? undefined}
            data-self={isOwnEvent}
            data-self-mention={isSelfMention || undefined}
            data-event-id={event.remote_event_id ?? event.event_or_transaction_id}
            data-has-reply={Boolean(event.reply_to_event_id)}
            data-timeline-event-id={event.remote_event_id ?? event.event_or_transaction_id}
            data-timeline-item-id={event.timeline_item_id}
            data-timeline-remote-event-id={event.remote_event_id ?? undefined}
            data-timeline-fully-read-marker-event={canSetFullyReadMarker ? "true" : undefined}
            data-timeline-read-receipt-event={canSendReadReceipt ? "true" : undefined}
            onPointerDownCapture={handlePointerDownCapture}
            onPointerUpCapture={handlePointerFocusEndCapture}
            onPointerCancelCapture={handlePointerFocusEndCapture}
            onClickCapture={handlePointerFocusEndCapture}
            onMouseOver={handleMouseOver}
            onMouseLeave={handleMouseLeave}
            onMouseOut={handleMouseOut}
            onFocusCapture={handleFocusCapture}
            onBlurCapture={handleBlurCapture}
        >
            <AnimatedImagePlaybackHoverProvider active={actionsHoverMounted}>
                <TimelineItemLayout
                    receiptGutterClassName={receiptGutterClassName}
                    reply={hasReplyPreview && (
                        <ReplyPreview
                            clientId={sharedProps.clientId}
                            highlighted={isHighlighted}
                            selfMention={isSelfMention}
                            repliedTo={repliedToEvent}
                            onScrollTo={handleScrollToReply}
                        />
                    )}
                    header={showSender && <>
                        <SenderNameButton
                            clientId={sharedProps.clientId}
                            userId={event.sender_id}
                            highlighted={isHighlighted}
                            selfMention={isSelfMention}
                            tag={sharedProps.isDirectRoom ? null : (sharedProps.tagByUserId?.get(event.sender_id) ?? null)}
                            onClick={handleSenderClick}
                        >
                            {name}
                        </SenderNameButton>
                        <span className="mx_MessageTimestamp shrink-0 text-xs text-muted-foreground">
                            {timestamp}
                        </span>
                        <StatusIcon status={event.status} />
                    </>}
                    avatar={<>
                        {showSender && (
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
                        )}
                        {!showSender && (
                            <span
                                aria-hidden="true"
                                className={cn(
                                    "pointer-events-none origin-right scale-75 shrink-0 whitespace-nowrap pt-0.5 text-xs tabular-nums text-muted-foreground transition-opacity",
                                    actionsPinned ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                                )}
                            >
                                {time}
                            </span>
                        )}
                    </>}
                    actions={(((roomActions || threadReply) && actionsMounted) || composeRoot || canPin) && !isEditing && (
                        <MessageInlineActions
                            clientId={sharedProps.clientId}
                            roomId={sharedProps.roomId}
                            event={event}
                            visible={actionsPinned}
                            isPickerOpen={isPickerOpen}
                            developerMode={roomActions && developerMode}
                            canReact={canAddReaction && actionsMounted && canShowMatrixActions}
                            canPin={canPin}
                            canRemoveReaction={canRemoveReaction}
                            requireDeleteConfirmation={threadReply}
                            quickReactionKeys={sharedProps.quickReactionKeys}
                            roomEmoticonMap={sharedProps.roomEmoticonMap}
                            autoplayGifs={sharedProps.autoplayGifs}
                            onToggleReaction={sharedProps.onToggleReaction}
                            onReply={roomActions && canPost && canShowMatrixActions && matrixEventId ? handleReply : null}
                            threadAction={threadAction}
                            onEdit={canShowMatrixActions && canEdit ? handleEdit : null}
                            onOpenPicker={sharedProps.onOpenPicker}
                            onRedact={canShowMatrixActions && matrixEventId ? handleRedact : null}
                            onRequestRedact={
                                canShowMatrixActions && matrixEventId ? handleRequestRedact : null
                            }
                            canRedact={
                                actionable && canShowMatrixActions
                                && (isOwnEvent ? canRemoveReaction : sharedProps.canRedactOthers)
                            }
                        />
                    )}
                    notice={(roomActions || event.thread_root_event_id) && <EventTileDeliveryNotice
                        recoveryFailed={localEchoActions.recoveryFailed}
                        canDiscard={localEchoActions.canDiscard}
                        canRetry={localEchoActions.canRetry}
                        clientId={sharedProps.clientId}
                        event={event}
                        isDiscarding={localEchoActions.isDiscarding}
                        isEdited={event.is_edited}
                        isEditing={isEditing}
                        isRetrying={localEchoActions.isRetrying}
                        onDiscard={localEchoActions.handleDiscard}
                        onRetry={localEchoActions.handleRetry}
                        roomId={sharedProps.roomId}
                        undelivered={undelivered}
                    />}
                    footer={!isEditing && (roomActions || threadReply) && <>
                        {hasThreadCard && threadRootId && (
                            <ThreadCard clientId={sharedProps.clientId} rootId={threadRootId}
                                root={threadRootId === matrixEventId ? event : context?.original ?? null}
                                summary={cardSummary ?? { count: null, latest: null }} onOpen={onOpenThread} />
                        )}
                        {matrixEventId && sharedProps.onToggleReaction && (
                        <ReactionPills
                            clientId={sharedProps.clientId}
                            roomId={sharedProps.roomId}
                            reactions={event.reactions}
                            onToggle={sharedProps.onToggleReaction}
                            canAdd={canAddReaction}
                            canRemove={canRemoveReaction}
                            onOpenPicker={canAddReaction && actionsMounted ? sharedProps.onOpenPicker : undefined}
                            eventId={matrixEventId}
                            isPickerOpen={isPickerOpen}
                            roomEmoticonMap={sharedProps.roomEmoticonMap}
                            autoplayGifs={sharedProps.autoplayGifs}
                        />
                    )}</>}
                >
                    {isEditing ? (
                        <InlineMessageEditComposer
                            clientId={sharedProps.clientId}
                            event={event}
                            emojiEntries={sharedProps.editEmojiEntries ?? []}
                            members={sharedProps.editMembers ?? []}
                            membersLoading={sharedProps.editMembersLoading}
                            loadMembers={sharedProps.loadEditMembers}
                            roomEmoticonMap={sharedProps.roomEmoticonMap}
                            mentionLabelMap={sharedProps.editMentionLabelMap ?? EMPTY_MENTION_LABEL_MAP}
                            saveAllowed={permissions === undefined || Boolean(permissions?.can_send_message)}
                            onCancel={sharedProps.onCancelEdit!}
                            onSave={sharedProps.onSaveEdit!}
                        />
                    ) : (
                        <MessageContent
                            clientId={sharedProps.clientId}
                            roomId={sharedProps.roomId}
                            event={event}
                            senderName={name}
                            roomEmoticonMap={sharedProps.roomEmoticonMap}
                            autoplayGifs={sharedProps.autoplayGifs}
                            collapseImagesByDefault={sharedProps.collapseImagesByDefault}
                            previewMedia={sharedProps.previewMedia}
                            previewUrls={sharedProps.previewUrls}
                            autoLoadRemoteGifLinks={sharedProps.autoLoadRemoteGifLinks ?? false}
                            undelivered={undelivered}
                        />
                    )}
                </TimelineItemLayout>
            </AnimatedImagePlaybackHoverProvider>

            <div
                className="mx_ReadReceiptGroup pointer-events-none absolute right-3 bottom-1 z-10 flex items-center justify-end"
                aria-live="off"
                data-timeline-receipt-slot
            >
                <ReadReceiptGroup
                    clientId={sharedProps.clientId}
                    roomId={sharedProps.roomId}
                    threadRootId={sharedProps.threadRootId}
                    remoteEventId={matrixEventId}
                    senderId={event.sender_id}
                    isDirectRoom={sharedProps.isDirectRoom}
                    showReadReceipts={sharedProps.showReadReceipts ?? true}
                    suppressed={suppressReadReceipts}
                />
            </div>
        </li>
    );
}

export const EventTile = memo(
    EventTileComponent,
    (previous, next) =>
        previous.event === next.event
        && previous.isHighlighted === next.isHighlighted
        && previous.isPickerOpen === next.isPickerOpen
        && previous.repliedToEvent === next.repliedToEvent
        && sharedPropsEqualForTile(previous.sharedProps, next.sharedProps, next.event)
        && previous.showSender === next.showSender,
);
