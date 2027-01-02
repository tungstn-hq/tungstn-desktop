import type { TimelineThreadCard } from "../chat/thread-room-projection";
import { memo, useCallback, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import type { MemberInfo, ReactionExtraMetadata, TimelineEventData } from "@/core/types";
import type { ReplyPreviewEvent } from "@/features/timeline/model/reply-preview-event";
import { Avatar } from "@/components/ui/avatar";
import { SenderNameButton } from "./sender-name-button";
import { Button } from "@/components/ui/button";
import { useClientStore } from "@/stores/client-store";
import { useUserInfoPopover } from "@/features/user-info-popover";
import {
    useTimelineDiscardLocalMessageAction,
    useTimelineRetryLocalMessageAction,
} from "@/features/timeline/state/timeline-store-access";
import { isDiscardableLocalMessage } from "@/features/timeline/state/timeline-local-message-state";
import { cn } from "@/lib/utils";
import { SELF_MENTION_ROW_CLASS } from "../../rich-text/mention-styles";
import { formatTimelineTime, formatTimelineTimestamp } from "../../model/timeline-format";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import type { QuickReactionItem } from "../emoji-mart-frequent";
import type { MessageRedactionRequest } from "./message-actions";
import {
    ReactionPills,
    ReplyPreview,
} from "./message-actions";
import { StateMessage } from "../../renderers/state-message";
import { MessageContent } from "./message-content";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import { SimpleTooltip } from "@/components/ui/tooltip";

const AVATAR_COLORS = [
    "#6366f1", "#8b5cf6", "#ec4899", "#f43f5e",
    "#f97316", "#22c55e", "#14b8a6", "#3b82f6",
];

function colorFor(s: string): string {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length]!;
}

function StatusIcon({ status }: { status: TimelineEventData["status"] }) {
    const { t } = useTranslation();

    if (status === "Synced" || status === "Sent") return null;
    if (status === "Sending") {
        return (
            <SimpleTooltip content={t("timeline.message.status.sending", { defaultValue: "Sending" })}>
                <span
                    role="img"
                    className="text-xs text-muted-foreground"
                    aria-label={t("timeline.message.status.sending", { defaultValue: "Sending" })}
                >
                    ●
                </span>
            </SimpleTooltip>
        );
    }
    if (typeof status === "object" && "Error" in status) {
        return <span className="text-xs text-destructive" title={status.Error.message}>⚠</span>;
    }
    return null;
}

function isErrorStatus(status: TimelineEventData["status"]): status is { Error: { message: string } } {
    return typeof status === "object" && status !== null && "Error" in status;
}

export interface MessageItemProps {
    clientId: string;
    roomId: string;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    tagByUserId?: import("@/features/room-members").UserTagLookup;
    isDirectRoom?: boolean;
    autoplayGifs: boolean;
    collapseImagesByDefault: boolean;
    previewMedia: boolean;
    previewUrls: boolean;
    autoLoadRemoteGifLinks?: boolean;
    showStateEvents: boolean;
    event: TimelineEventData;
    /** Whether to show the sender avatar/name (false when grouped with previous). */
    showSender: boolean;
    /** The event being replied to, if any, for rich reply preview. */
    repliedToEvent: ReplyPreviewEvent | null;
    /** Called when a rendered reply preview should jump to its referenced event. */
    onScrollToReply?: (eventId: string) => void;
    /** Called when an existing reaction pill is toggled. Omit in read-only render contexts. */
    onToggleReaction?: (eventId: string, key: string) => void;
    /** Opens the shared reaction picker for this event. */
    onOpenPicker?: (eventId: string, anchorRect: DOMRect) => void;
    /** Whether to flash a highlight on this message (e.g. after scroll-to-reply). */
    isHighlighted?: boolean;
    /** Whether the timeline action overlay is currently open for this event. */
    actionActive?: boolean;
    /** Enables timeline hover styling. Disable for standalone render contexts like search cards. */
    hoverable?: boolean;
    className?: string;
}

export interface TimelineMessageItemSharedProps {
    readOnly?: boolean;
    threadRootId?: string;
    unconfirmedThreadEntryId?: string;
    unconfirmedThreadRootId?: string;
    permissions?: import("@/core/types").Permissions | null;
    threadCards?: ReadonlyMap<string, TimelineThreadCard>;
    onOpenThread?: (rootId: string, trigger: HTMLElement, compose?: { reply: TimelineEventData | null }) => void;
    clientId: string;
    roomId: string;
    roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    tagByUserId?: import("@/features/room-members").UserTagLookup;
    isDirectRoom?: boolean;
    showReadReceipts?: boolean;
    autoplayGifs: boolean;
    collapseImagesByDefault: boolean;
    previewMedia: boolean;
    previewUrls: boolean;
    autoLoadRemoteGifLinks?: boolean;
    showStateEvents: boolean;
    quickReactions: QuickReactionItem[];
    onToggleReaction: (eventId: string, key: string, metadata?: ReactionExtraMetadata) => void;
    onReply: (event: TimelineEventData) => void;
    onBeginEdit: (event: TimelineEventData) => void;
    onScrollToReply?: (eventId: string) => void;
    onOpenPicker: (eventId: string, anchorRect: DOMRect) => void;
    onRedact: (eventId: string) => void;
    onRequestRedact: (request: MessageRedactionRequest) => void;
    /** Whether the current user has permission to redact others' messages. */
    canRedactOthers: boolean;
    editingEventId?: string | null;
    editEmojiEntries?: EffectiveEmoticonEntry[];
    editMembers?: MemberInfo[];
    editMembersLoading?: boolean;
    loadEditMembers?: () => Promise<MemberInfo[]>;
    editMentionLabelMap?: ReadonlyMap<string, string>;
    onCancelEdit?: () => void;
    onSaveEdit?: (event: TimelineEventData, body: string) => Promise<void>;
}

function MessageItemInner({
    clientId,
    roomId,
    event,
    roomEmoticonMap,
    tagByUserId,
    isDirectRoom = false,
    autoplayGifs,
    collapseImagesByDefault,
    previewMedia,
    previewUrls,
    autoLoadRemoteGifLinks = false,
    showSender,
    showStateEvents,
    repliedToEvent,
    onToggleReaction,
    onOpenPicker,
    onScrollToReply,
    isHighlighted,
    actionActive = false,
    hoverable = true,
    className,
}: MessageItemProps) {
    const { t } = useTranslation();
    const { content } = event;

    const avatarColor = useMemo(() => colorFor(event.sender_id), [event.sender_id]);
    const [isRetrying, setIsRetrying] = useState(false);
    const [isDiscarding, setIsDiscarding] = useState(false);
    const selfUserId = useClientStore((s) => s.myProfile?.user_id ?? null);
    const isSelfMention = Boolean(selfUserId && event.mentioned_user_ids.includes(selfUserId));
    const retryLocalMessage = useTimelineRetryLocalMessageAction();
    const discardLocalMessage = useTimelineDiscardLocalMessageAction();
    const { open: openPopover } = useUserInfoPopover();

    const handleSenderClick = useCallback((e: ReactMouseEvent<HTMLElement>) => {
        openPopover(event.sender_id, clientId, e.currentTarget.getBoundingClientRect(), roomId);
    }, [openPopover, event.sender_id, clientId, roomId]);

    if (content.type === "State") {
        return (
            <StateMessage
                clientId={clientId}
                roomId={roomId}
                event={event}
                showSender={showSender}
                developerMode={showStateEvents}
            />
        );
    }

    if (content.type === "Redacted") {
        return (
            <div className="flex items-center justify-center py-1">
                <p className="text-xs italic text-muted-foreground">
                    {t("timeline.message.deleted", { defaultValue: "Message deleted" })}
                </p>
            </div>
        );
    }

    const name = event.sender_name || event.sender_id;
    const initial = name.slice(0, 1).toUpperCase();
    const undelivered = isErrorStatus(event.status);
    const matrixEventId = event.remote_event_id;
    const canRetry = Boolean(
        undelivered
        && event.transaction_id
        && event.local_send_state
        && event.sender_id === selfUserId
    );
    const canDiscard = event.sender_id === selfUserId && isDiscardableLocalMessage(event);
    const hasReplyPreview = Boolean(event.reply_to_event_id && onScrollToReply && repliedToEvent);

    const handleScrollToReply = useCallback(() => {
        if (event.reply_to_event_id) {
            onScrollToReply?.(event.reply_to_event_id);
        }
    }, [event.reply_to_event_id, onScrollToReply]);

    const handleRetry = async () => {
        if (!canRetry || isRetrying) return;
        setIsRetrying(true);
        try {
            await retryLocalMessage(clientId, roomId, event.transaction_id!);
        } finally {
            setIsRetrying(false);
        }
    };

    const handleDiscard = async () => {
        if (!canDiscard || isDiscarding) return;
        setIsDiscarding(true);
        try {
            await discardLocalMessage(clientId, roomId, event.transaction_id!);
        } finally {
            setIsDiscarding(false);
        }
    };

    const hoverClassName = actionActive ? "bg-accent/30" : "group-hover:bg-accent/30";
    return (
        <div
            className={cn(
                "flex gap-3 px-4 py-1",
                showSender && "mt-1",
                isSelfMention
                    ? SELF_MENTION_ROW_CLASS
                    : hoverable && hoverClassName,
                isHighlighted && "message-highlight",
                className,
            )}
            data-self-mention={isSelfMention || undefined}
        >
            <div
                className={cn(
                    "flex w-9 shrink-0 self-start justify-end",
                    showSender
                        ? "h-[calc(1lh+var(--spacing)*5.5)] items-center text-sm leading-relaxed"
                        : "h-9 items-start",
                    hasReplyPreview && "mt-7",
                )}
            >
                {showSender ? (
                    <Avatar
                        size="lg"
                        userId={event.sender_id}
                        src={event.sender_avatar_url}
                        alt={name}
                        fallback={initial}
                        fallbackColor={avatarColor}
                        clientId={clientId}
                        className="h-9 w-9 cursor-pointer"
                        onClick={handleSenderClick}
                    />
                ) : (
                    <span
                        aria-hidden="true"
                        className="pointer-events-none origin-right scale-75 shrink-0 whitespace-nowrap pt-0.5 text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100"
                    >
                        {formatTimelineTime(event.timestamp)}
                    </span>
                )}
            </div>

            <div className="min-w-0 flex-1">
                {hasReplyPreview && (
                    <ReplyPreview
                        clientId={clientId}
                        highlighted={isHighlighted}
                        selfMention={isSelfMention}
                        repliedTo={repliedToEvent}
                        onScrollTo={handleScrollToReply}
                    />
                )}

                {showSender && (
                    <div className="flex items-baseline gap-2 pb-0.5">
                        <SenderNameButton
                            clientId={clientId}
                            userId={event.sender_id}
                            highlighted={isHighlighted}
                            selfMention={isSelfMention}
                            tag={isDirectRoom ? null : (tagByUserId?.get(event.sender_id) ?? null)}
                            onClick={handleSenderClick}
                        >
                            {name}
                        </SenderNameButton>
                        <span className="text-xs text-muted-foreground">{formatTimelineTimestamp(event.timestamp)}</span>
                        <StatusIcon status={event.status} />
                    </div>
                )}

                <MessageContent
                    clientId={clientId}
                    roomId={roomId}
                    event={event}
                    senderName={name}
                    roomEmoticonMap={roomEmoticonMap}
                    autoplayGifs={autoplayGifs}
                    collapseImagesByDefault={collapseImagesByDefault}
                    previewMedia={previewMedia}
                    previewUrls={previewUrls}
                    autoLoadRemoteGifLinks={autoLoadRemoteGifLinks}
                    undelivered={undelivered}
                />

                {event.is_edited && (
                    <span className="text-xs leading-4 text-muted-foreground">
                        {t("timeline.message.edited", { defaultValue: "(edited)" })}
                    </span>
                )}

                {(undelivered || canDiscard) && (
                    <div className={`pt-1 text-xs ${undelivered ? "text-destructive" : "text-muted-foreground"}`}>
                        {undelivered
                            ? t("timeline.message.undelivered", { defaultValue: "Undelivered" })
                            : t("timeline.message.status.sending", { defaultValue: "Sending" })}
                        {canRetry && (
                            <>
                                {" · "}
                                <Button
                                    type="button"
                                    variant="link"
                                    size="sm"
                                    onClick={() => { void handleRetry(); }}
                                    disabled={isRetrying}
                                    className="h-auto p-0 text-xs"
                                >
                                    {isRetrying
                                        ? t("timeline.message.status.retrying", { defaultValue: "Retrying…" })
                                        : t("timeline.message.actions.retry", { defaultValue: "Retry" })}
                                </Button>
                            </>
                        )}
                        {canDiscard && (
                            <>
                                {" · "}
                                <Button
                                    type="button"
                                    variant="link"
                                    size="sm"
                                    onClick={() => { void handleDiscard(); }}
                                    disabled={isDiscarding}
                                    className="h-auto p-0 text-xs"
                                >
                                    {isDiscarding
                                        ? t("timeline.message.status.discarding", { defaultValue: "Discarding…" })
                                        : t("timeline.message.actions.discard", { defaultValue: "Discard" })}
                                </Button>
                            </>
                        )}
                    </div>
                )}

                {matrixEventId && onToggleReaction && (
                    <ReactionPills
                        clientId={clientId}
                        roomId={roomId}
                        reactions={event.reactions}
                        onToggle={onToggleReaction}
                        onOpenPicker={onOpenPicker}
                        eventId={matrixEventId}
                        isPickerOpen={actionActive}
                        roomEmoticonMap={roomEmoticonMap}
                        autoplayGifs={autoplayGifs}
                    />
                )}
            </div>
        </div>
    );
}

export const MessageItem = memo(
    MessageItemInner,
    (prev, next) =>
        prev.event === next.event
        && prev.clientId === next.clientId
        && prev.roomId === next.roomId
        && prev.roomEmoticonMap === next.roomEmoticonMap
        && prev.tagByUserId === next.tagByUserId
        && prev.isDirectRoom === next.isDirectRoom
        && prev.autoplayGifs === next.autoplayGifs
        && prev.collapseImagesByDefault === next.collapseImagesByDefault
        && prev.previewMedia === next.previewMedia
        && prev.previewUrls === next.previewUrls
        && (prev.autoLoadRemoteGifLinks ?? false) === (next.autoLoadRemoteGifLinks ?? false)
        && prev.showSender === next.showSender
        && prev.showStateEvents === next.showStateEvents
        && prev.repliedToEvent === next.repliedToEvent
        && prev.onToggleReaction === next.onToggleReaction
        && prev.onOpenPicker === next.onOpenPicker
        && prev.onScrollToReply === next.onScrollToReply
        && prev.isHighlighted === next.isHighlighted
        && prev.actionActive === next.actionActive
        && prev.hoverable === next.hoverable
        && prev.className === next.className,
);
