import type { ReadingPosition } from "../../state/reading-position";
import type { TimelineThreadCard } from "../chat/thread-room-projection";
import { useWindowActive } from "@/hooks/use-window-active";
import { useTimelineAutoRead } from "./use-timeline-auto-read";
import { useTimelineReadInteraction } from "./use-timeline-read-interaction";
import { useUsernameGroupHover } from "./use-username-group-hover";
import { readViewportAnchor, useDurableReadingPosition, type ViewportAnchor } from "./use-durable-reading-position";
import {
    forwardRef,
    useCallback,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type UIEvent,
} from "react";
import type { MemberInfo, ReactionExtraMetadata, TimelineEventData, TimelineItemData } from "@/core/types";
import { cn } from "@/lib/utils";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import {
    EMOJI_MART_FREQUENT_CHANGED_EVENT,
    getEmojiMartFrequentQuickReactions,
} from "../emoji-mart-frequent";
import { useReplyDetails } from "./use-reply-details";
import { MessagePanel } from "./message-panel";
import { TimelinePredecessorBanner, type TimelinePredecessor } from "./timeline-predecessor-banner";
import { useTimelinePredecessorBanner } from "./use-timeline-predecessor-banner";
import { buildMessageListBaseItems } from "./message-panel-rows";
import type { TimelineMessageItemSharedProps } from "./message-item";
import { MessageDeleteDialog, type MessageRedactionRequest } from "./message-actions";
import { ReadReceiptPopoverHost } from "./read-receipt-popover-host";
import { ScrollPanel, type ScrollToTokenOptions } from "./scroll-panel";
import type { ViewportAnchorPurpose } from "./scroll-panel-anchors";
import { useTimelineEventHighlight } from "./use-timeline-event-highlight";
import { useTimelinePagination, type TimelinePaginator } from "./use-timeline-pagination";
import { projectTimelineReadMarker, type TimelineReadMarker } from "./timeline-read-marker";
import { useTimelineReactionPicker } from "./use-timeline-reaction-picker";
import {
    useTimelineViewportState,
    visibleReadProgressTargets,
    type TimelineReadProgressTargets,
} from "./use-timeline-viewport-state";
import {
    JumpToPresentNotice,
    ReactionPickerOverlay,
    TimelineLoadOlderNotice,
    TimelineLoadingOverlay,
    TimelineSpinner,
    UnreadMarkerNotice,
    UnreadThreadsNotice,
    useDelayedTrue,
} from "./timeline-panel-presentation";
import { captureVisibleTimelineSnapshot } from "./timeline-fill-policy";
import {
    currentRoomSwitchIdentity,
    markRoomSwitchPhase,
} from "@/core/performance/room-switch-performance";
import { useLiveTimelineBottomPin } from "./use-live-timeline-bottom-pin";
import { useInitialTimelinePresentation } from "./use-initial-timeline-presentation";
import { INITIAL_TIMELINE_LOADING_INDICATOR_DELAY_MS } from "./initial-timeline-presentation";
import { CHAT_SKELETON } from "./message-list.constants";

const JUMP_TO_PRESENT_STABILITY_DELAY_MS = 80;

export interface TimelinePanelHandle {
    readVisible?: () => void;
    getVisibleReadTargets?: () => TimelineReadProgressTargets | null;
    captureReadingPosition?: () => ReadingPosition | undefined;
    isAtBottom?: () => boolean;
    getViewportAnchor?: () => ViewportAnchor | null;
    restoreViewportAnchor?: (anchor: ViewportAnchor, purpose?: ViewportAnchorPurpose) => boolean;
    findRow?: (eventId: string) => HTMLElement | undefined;
    scrollToBottom: () => void;
    scrollToEvent: (eventId: string, options?: TimelineScrollToEventOptions) => boolean;
}

export interface TimelineScrollToEventOptions {
    smooth?: boolean;
    viewportOffset?: number;
    verifyCenter?: boolean;
}

export type { TimelineReadProgressTargets } from "./use-timeline-viewport-state";
export type { TimelinePredecessor } from "./timeline-predecessor-banner";

export interface UnreadThreadNoticeItem {
    rootId: string;
    activityKey: string;
    hasMention: boolean;
}

export interface TimelineUnreadThreadsNotice {
    threads: readonly UnreadThreadNoticeItem[];
    dismissedByRoot: ReadonlyMap<string, string>;
    onOpenThread: (rootId: string, trigger: HTMLButtonElement) => void;
    onOpenList: () => void;
    onDismiss: (threads: readonly UnreadThreadNoticeItem[]) => void;
}

export interface TimelineUnreadMarkerNotice {
    fullyReadEventId: string | null;
    hasOffWindowUnread: boolean;
    onJumpToEvent: (eventId: string) => void;
    onMarkAsRead: () => void;
}

export interface TimelinePanelProps {
    readOnly?: boolean;
    paginationEnabled?: boolean;
    permissions?: TimelineMessageItemSharedProps["permissions"];
    suspendRoomScroll?: boolean;
    threadRootId?: string;
    unconfirmedThreadEntryId?: string;
    unconfirmedThreadRootId?: string;
    threadCards?: ReadonlyMap<string, TimelineThreadCard>;
    unreadMarkerNotice?: TimelineUnreadMarkerNotice;
    unreadThreadsNotice?: TimelineUnreadThreadsNotice;
    onOpenThread?: (rootId: string, trigger: HTMLElement, compose?: { reply: TimelineEventData | null }) => void;
    backPaginating?: boolean;
    autoplayGifs: boolean;
    canRedactOthers: boolean;
    clientId: string;
    collapseImagesByDefault: boolean;
    emojiEntries: EffectiveEmoticonEntry[];
    emoticonMap: ReadonlyMap<string, RenderedEmoticon>;
    tagByUserId?: ReadonlyMap<string, import("@/features/room-members").ResolvedTag>;
    isDirectRoom?: boolean;
    showReadReceipts?: boolean;
    eventById: Map<string, TimelineEventData>;
    events: TimelineEventData[];
    editingEventId?: string | null;
    editMembers?: MemberInfo[];
    editMembersLoading?: boolean;
    loadEditMembers?: () => Promise<MemberInfo[]>;
    editMentionLabelMap?: ReadonlyMap<string, string>;
    fetchReplyDetails: (
        clientId: string,
        roomId: string,
        replyingEventId: string,
    ) => Promise<void>;
    focusedEventId: string | null;
    forwardPaginating?: boolean;
    hitEnd: boolean;
    hitStart: boolean;
    ignoredUserIds?: ReadonlySet<string>;
    isLiveTimeline: boolean;
    presentationPending: boolean;
    isViewingHistory: boolean;
    items: TimelineItemData[];
    readMarker: TimelineReadMarker | null;
    onJumpToPresent: () => void;
    onRenderReady?: () => void;
    onPositionReady?: (ready: boolean) => void;
    onViewportScroll?: () => void;
    positionBlocked?: boolean;
    revealBlocked?: boolean;
    captureBlocked?: boolean;
    suppressLoadingIndicator?: boolean;
    onRequestEventFocus?: (eventId: string) => void;
    onReadInteraction?: (targets: TimelineReadProgressTargets) => void | Promise<boolean | void>;
    autoReadEnabled?: boolean;
    isWindowFocused?: boolean;
    confirmedThreadReadIds?: ReadonlySet<string>;
    onVisibleFullyReadChange?: (eventId: string | null) => void;
    onBeginEdit: (event: TimelineEventData) => void;
    onRedact: (eventId: string) => void;
    onReply: (event: TimelineEventData) => void;
    onCancelEdit?: () => void;
    onSaveEdit?: (event: TimelineEventData, body: string) => Promise<void>;
    onToggleReaction: (eventId: string, key: string, metadata?: ReactionExtraMetadata) => void;
    paginateBackward: TimelinePaginator;
    paginateForward: TimelinePaginator;
    unpaginateAroundScrollToken: (
        clientId: string,
        roomId: string,
        backwards: boolean,
        scrollToken: string,
    ) => void;
    previewMedia: boolean;
    previewUrls: boolean;
    autoLoadRemoteGifLinks?: boolean;
    predecessor?: TimelinePredecessor;
    presentationGeneration?: number;
    roomId: string;
    showStateEvents: boolean;
    viewKey: string;
}

export const TimelinePanel = forwardRef<TimelinePanelHandle, TimelinePanelProps>(function TimelinePanel(
    {
        canRedactOthers,
        autoplayGifs,
        backPaginating = false,
        clientId,
        collapseImagesByDefault,
        emojiEntries,
        emoticonMap,
        tagByUserId,
        isDirectRoom = false,
        showReadReceipts = true,
        eventById,
        events,
        editingEventId = null,
        editMembers,
        editMembersLoading,
        loadEditMembers,
        editMentionLabelMap,
        fetchReplyDetails,
        focusedEventId,
        forwardPaginating = false,
        hitEnd,
        hitStart,
        ignoredUserIds,
        isLiveTimeline,
        presentationPending,
        isViewingHistory,
        items,
        readMarker,
        onJumpToPresent,
        onRenderReady,
        onPositionReady,
        onViewportScroll,
        positionBlocked = false,
        revealBlocked = false,
        captureBlocked = false,
        suppressLoadingIndicator = false,
        readOnly = false,
        paginationEnabled = !readOnly,
        permissions,
        suspendRoomScroll = false,
        threadRootId,
        unconfirmedThreadEntryId,
        unconfirmedThreadRootId,
        threadCards,
        unreadMarkerNotice,
        unreadThreadsNotice,
        onOpenThread,
        onRequestEventFocus,
        onReadInteraction,
        autoReadEnabled,
        isWindowFocused,
        confirmedThreadReadIds,
        onVisibleFullyReadChange,
        onBeginEdit,
        onRedact,
        onReply,
        onCancelEdit,
        onSaveEdit,
        onToggleReaction,
        paginateBackward,
        paginateForward,
        unpaginateAroundScrollToken,
        previewMedia,
        previewUrls,
        autoLoadRemoteGifLinks = false,
        predecessor,
        presentationGeneration = 0,
        roomId,
        showStateEvents,
        viewKey,
    },
    ref,
) {
    const usernameGroupHover = useUsernameGroupHover();
    const scrollPanelRef = useRef<ScrollPanel | null>(null);
    useLayoutEffect(() => {
        // The parked row can change identity while the thread is open. Resume the
        // panel's current anchor when the room takes back its viewport.
        if (!suspendRoomScroll) scrollPanelRef.current?.resumeReading();
    }, [suspendRoomScroll]);
    const focusNavigation = useRef(positionBlocked);
    if (positionBlocked) focusNavigation.current = true;
    const presentationKey = `${presentationGeneration}:${viewKey}`;
    const [viewportReadyPresentationKey, setViewportReadyPresentationKey] = useState<string | null>(null);
    const [fillSettledPresentationKey, setFillSettledPresentationKey] = useState<string | null>(null);
    const [redactionRequest, setRedactionRequest] = useState<MessageRedactionRequest | null>(null);
    const panelElement = useRef<HTMLDivElement>(null);
    const returnFocus = useRef<(() => void) | null>(null);
    const redactionView = useRef(viewKey);
    const confirmed = useRef(false);
    const [emojiFrequentVersion, setEmojiFrequentVersion] = useState(0);
    const { highlightedEventId, highlightEvent } = useTimelineEventHighlight({
        focusedEventId,
        viewKey,
    });
    const activeRemoteEventIds = useMemo(() => {
        const ids = new Set<string>();
        for (const item of items) {
            if (item.type === "Event" && item.event.remote_event_id) ids.add(item.event.remote_event_id);
        }
        return ids;
    }, [items]);
    const trackedUnreadThreadIds = useMemo(() => {
        if (!unreadThreadsNotice || unreadThreadsNotice.threads.length === 0) return undefined;
        const tracked = new Set<string>();
        for (const entry of unreadThreadsNotice.threads) {
            if (activeRemoteEventIds.has(entry.rootId)) tracked.add(entry.rootId);
        }
        return tracked.size > 0 ? tracked : undefined;
    }, [activeRemoteEventIds, unreadThreadsNotice]);
    const windowActive = useWindowActive();
    const effectiveWindowFocused = isWindowFocused ?? windowActive;
    const viewportUpdatedCallbackRef = useRef<(() => void) | null>(null);
    const handleViewportUpdated = useCallback(() => {
        viewportUpdatedCallbackRef.current?.();
    }, []);
    const acceptsVisibleFullyRead = useCallback((id: string) => {
        if (threadRootId) return false;
        const row = eventById.get(id);
        return Boolean(row?.is_remote && !row.thread_root_event_id && row.content.type !== "Encrypted");
    }, [eventById, threadRootId]);
    const {
        isFarFromBottom,
        isReadMarkerAboveViewport,
        markAtBottom,
        measuredTrackedEventIds,
        scheduleViewportStateUpdate,
        visibleTrackedEventIds,
    } = useTimelineViewportState({
        acceptsVisibleFullyRead,
        eventsLength: events.length,
        isViewingHistory,
        items,
        onViewportUpdated: handleViewportUpdated,
        onVisibleFullyReadChange,
        readMarkerKey: readMarker?.nextEventId ?? null,
        scrollPanelRef,
        showStateEvents,
        trackedEventIds: trackedUnreadThreadIds,
    });
    const hasOffWindowUnreadMarker = Boolean(
        readMarker === null
        && unreadMarkerNotice?.hasOffWindowUnread
        && unreadMarkerNotice.fullyReadEventId
        && !activeRemoteEventIds.has(unreadMarkerNotice.fullyReadEventId),
    );
    const showUnreadMarkerNotice = Boolean(
        !readOnly
        && !threadRootId
        && unreadMarkerNotice
        && (
            (readMarker !== null && isReadMarkerAboveViewport)
            || hasOffWindowUnreadMarker
        ),
    );
    const offViewUnreadThreads = useMemo(() => {
        if (!unreadThreadsNotice || unreadThreadsNotice.threads.length === 0) return [];
        return unreadThreadsNotice.threads.filter((entry) => (
            !activeRemoteEventIds.has(entry.rootId)
            || (
                visibleTrackedEventIds !== null
                && measuredTrackedEventIds !== null
                && measuredTrackedEventIds.has(entry.rootId)
                && !visibleTrackedEventIds.has(entry.rootId)
            )
        ));
    }, [activeRemoteEventIds, measuredTrackedEventIds, unreadThreadsNotice, visibleTrackedEventIds]);
    const showUnreadThreadsNotice = Boolean(
        !readOnly
        && unreadThreadsNotice
        && offViewUnreadThreads.length > 0
        && !offViewUnreadThreads.every((entry) => {
            const dismissedKey = unreadThreadsNotice.dismissedByRoot.get(entry.rootId);
            if (!dismissedKey) return false;
            if (dismissedKey === entry.activityKey) return true;
            if (!dismissedKey.startsWith(":")) return false;
            const separator = entry.activityKey.lastIndexOf(":");
            return separator >= 0 && entry.activityKey.slice(separator) === dismissedKey;
        }),
    );
    const handleOpenUnreadThreadsNotice = useCallback((trigger: HTMLButtonElement) => {
        if (!unreadThreadsNotice || offViewUnreadThreads.length === 0) return;
        if (offViewUnreadThreads.length === 1) {
            unreadThreadsNotice.onOpenThread(offViewUnreadThreads[0]!.rootId, trigger);
            return;
        }
        unreadThreadsNotice.onOpenList();
    }, [offViewUnreadThreads, unreadThreadsNotice]);
    const handleDismissUnreadThreadsNotice = useCallback(() => {
        if (!unreadThreadsNotice || offViewUnreadThreads.length === 0) return;
        unreadThreadsNotice.onDismiss(offViewUnreadThreads);
    }, [offViewUnreadThreads, unreadThreadsNotice]);
    const handleExplicitReadInteraction = useCallback((targets: TimelineReadProgressTargets) => {
        if (targets.fullyReadEventId) {
            onVisibleFullyReadChange?.(targets.fullyReadEventId);
        }
        onReadInteraction?.(targets);
    }, [onReadInteraction, onVisibleFullyReadChange]);
    const { readVisible, interactionProps } = useTimelineReadInteraction({
        report: onReadInteraction ? handleExplicitReadInteraction : undefined,
        scrollPanelRef,
        viewKey,
        eventById,
        threadRootId,
        confirmedThreadReadIds,
        isWindowFocused: effectiveWindowFocused,
    });
    const fillEnabled = paginationEnabled && !presentationPending && !suspendRoomScroll;
    const allowForwardFill = isViewingHistory || Boolean(threadRootId);
    const followBottom = !isViewingHistory && (!threadRootId || hitEnd);
    const {
        backwardFillPaused,
        handleFillRequest,
        handleUnfillRequest,
        observeViewportScroll,
        requestManualBackwardFill,
    } = useTimelinePagination({
        clientId,
        hitEnd,
        hitStart,
        allowForwardFill,
        enabled: fillEnabled,
        serialize: Boolean(threadRootId),
        items,
        showStateEvents,
        ignoredUserIds,
        presentationGeneration,
        paginateBackward,
        paginateForward,
        roomId,
        scrollPanelRef,
        unpaginateAroundScrollToken,
        viewKey,
    });
    const visibleEventCount = useMemo(
        () => captureVisibleTimelineSnapshot(items, showStateEvents, ignoredUserIds).count,
        [ignoredUserIds, items, showStateEvents],
    );
    const displayItems = useMemo(() => projectTimelineReadMarker(items, readMarker), [items, readMarker]);
    const togglePickedReaction = useCallback((id: string, key: string, metadata?: ReactionExtraMetadata) => {
        const event = eventById.get(id);
        if (!event?.is_remote || event.is_redacted || id === unconfirmedThreadEntryId) return;
        if (readOnly && (!threadRootId || id === threadRootId || event.thread_root_event_id !== threadRootId)) return;
        const own = event.reactions.some((group) => group.key === key && group.includes_self);
        const permission = own ? "can_redact_own" : "can_react";
        const allowed = permissions === undefined ? !readOnly : permissions?.[permission];
        if (!allowed) return;
        if (metadata !== undefined) onToggleReaction(id, key, metadata);
        else onToggleReaction(id, key);
    }, [eventById, onToggleReaction, permissions, readOnly, threadRootId, unconfirmedThreadEntryId]);
    const {
        closePicker,
        openPicker,
        pickerState,
        selectReaction,
    } = useTimelineReactionPicker(togglePickedReaction);
    const maskInitialFill = !readOnly || (Boolean(threadRootId) && isLiveTimeline && !isViewingHistory);
    const noInitialFillNeeded = hitStart && (!allowForwardFill || hitEnd);
    const initialFillSettled =
        !maskInitialFill
        || suspendRoomScroll
        || noInitialFillNeeded
        || fillSettledPresentationKey === presentationKey;
    const initialFillPending =
        maskInitialFill
        && !suspendRoomScroll
        && !noInitialFillNeeded
        && viewportReadyPresentationKey !== presentationKey
        && fillSettledPresentationKey !== presentationKey;
    const suppressInitialLookaheadSpinner =
        !initialFillSettled
        && isLiveTimeline
        && !isViewingHistory
        && !isFarFromBottom;
    const showBackPaginationSpinner = useDelayedTrue(
        backPaginating && !hitStart && !suppressInitialLookaheadSpinner,
        CHAT_SKELETON.revealDelayMs,
    );
    const showForwardPaginationSpinner = useDelayedTrue(
        forwardPaginating && allowForwardFill && !hitEnd,
        CHAT_SKELETON.revealDelayMs,
    );

    const listItems = useMemo(() => buildMessageListBaseItems({
        ignoredUserIds,
        items,
        showSkeletons: false,
        showStateEvents,
    }), [ignoredUserIds, items, showStateEvents]);

    useReplyDetails({
        clientId,
        roomId,
        listItems,
        fetchReplyDetails,
    });

    useEffect(() => {
        const bumpVersion = () => setEmojiFrequentVersion((version) => version + 1);
        const handleStorage = (event: StorageEvent) => {
            if (event.key && !event.key.startsWith("emoji-mart.")) return;
            bumpVersion();
        };

        window.addEventListener(EMOJI_MART_FREQUENT_CHANGED_EVENT, bumpVersion);
        window.addEventListener("storage", handleStorage);
        return () => {
            window.removeEventListener(EMOJI_MART_FREQUENT_CHANGED_EVENT, bumpVersion);
            window.removeEventListener("storage", handleStorage);
        };
    }, []);

    useEffect(() => {
        closePicker();
    }, [closePicker, viewKey]);

    const quickReactions = useMemo(
        () => getEmojiMartFrequentQuickReactions({ roomEmoticonMap: emoticonMap }),
        [emojiFrequentVersion, emoticonMap],
    );

    const scrollToEvent = useCallback((eventId: string, options: TimelineScrollToEventOptions = {}) => {
        const scrollOptions: ScrollToTokenOptions = {
            smooth: options.smooth,
            offsetBase: options.verifyCenter ? 0.5 : 0,
            pixelOffset: options.verifyCenter ? -48 : -12,
        };
        const panel = scrollPanelRef.current;
        const found = options.viewportOffset === undefined
            ? panel?.scrollToToken(eventId, scrollOptions) ?? false
            : panel?.restoreViewportAnchor(eventId, options.viewportOffset) ?? false;
        if (found) highlightEvent(eventId);
        return found;
    }, [highlightEvent]);

    const scrollToBottom = useCallback(() => {
        scrollPanelRef.current?.scrollToBottom();
        markAtBottom();
    }, [markAtBottom]);

    const pinBottomSync = useCallback(() => {
        const panel = scrollPanelRef.current;
        if (!panel) return;
        panel.reconcileHeightAndAnchorSync("initial-pin");
        panel.scrollToBottom();
        markAtBottom();
    }, [markAtBottom]);

    const followUpPinBottom = useCallback(() => {
        const panel = scrollPanelRef.current;
        if (!panel || !panel.getScrollState().stuckAtBottom) return;
        panel.reconcileHeightAndAnchorSync("initial-pin-followup");
        panel.scrollToBottom();
        markAtBottom();
    }, [markAtBottom]);

    const scrollToReply = useCallback((eventId: string) => {
        const found = scrollToEvent(eventId, { smooth: false, verifyCenter: true });
        if (!found) onRequestEventFocus?.(eventId);
    }, [onRequestEventFocus, scrollToEvent]);

    const findRow = useCallback((id: string) => Array.from(scrollPanelRef.current?.getScrollNode()
        ?.querySelectorAll<HTMLElement>("[data-timeline-remote-event-id]") ?? []).find((row) => row.dataset.timelineRemoteEventId === id), []);

    const requestRedaction = useCallback((request: MessageRedactionRequest) => {
        confirmed.current = false;
        redactionView.current = viewKey;
        const rows = Array.from(scrollPanelRef.current?.getScrollNode()?.querySelectorAll<HTMLElement>(
            "[data-timeline-remote-event-id][tabindex]",
        ) ?? []);
        const index = rows.findIndex((row) => row.dataset.timelineRemoteEventId === request.eventId);
        const neighborId = (rows[index + 1] ?? rows[index - 1])?.dataset.timelineRemoteEventId;
        returnFocus.current = () => {
            const sameRow = findRow(request.eventId);
            const invokingControl = request.trigger.isConnected ? request.trigger : sameRow?.querySelector<HTMLElement>("[data-message-delete]");
            // The toolbar is rebuilt when power levels refresh. Keep cancellation
            // focused on its persistent reply and confirmation on a surviving row.
            const target = confirmed.current ? (neighborId && findRow(neighborId)) : (sameRow ?? invokingControl);
            (target || panelElement.current)?.focus({ preventScroll: true });
        };
        setRedactionRequest(request);
    }, [findRow, viewKey]);
    const redactionRow = redactionRequest && redactionView.current === viewKey && eventById.get(redactionRequest.eventId);
    const validRequest = redactionRow && !redactionRow.is_redacted && redactionRow.content.type !== "Redacted" ? redactionRequest : null;
    const canConfirm = Boolean(validRequest && (validRequest.own
        ? permissions === undefined || permissions?.can_redact_own
        : canRedactOthers));
    useEffect(() => {
        if (redactionRequest && !validRequest) setRedactionRequest(null);
    }, [redactionRequest, validRequest]);
    const restoreRedactionFocus = useCallback(() => {
        returnFocus.current?.();
        returnFocus.current = null;
    }, []);
    const handleRedactionDialogOpenChange = useCallback((open: boolean) => {
        if (!open) setRedactionRequest(null);
    }, []);

    const handleConfirmRedaction = useCallback((eventId: string) => {
        if (!canConfirm || eventId !== validRequest?.eventId) return;
        confirmed.current = true;
        onRedact(eventId);
        setRedactionRequest(null);
    }, [canConfirm, onRedact, validRequest]);

    const sharedProps = useMemo<TimelineMessageItemSharedProps>(() => ({
        clientId,
        roomId,
        roomEmoticonMap: emoticonMap,
        tagByUserId,
        isDirectRoom,
        showReadReceipts,
        readOnly, threadRootId, unconfirmedThreadEntryId, unconfirmedThreadRootId, threadCards, onOpenThread, permissions,
        autoplayGifs,
        collapseImagesByDefault,
        previewMedia,
        previewUrls,
        autoLoadRemoteGifLinks,
        showStateEvents,
        quickReactions,
        onToggleReaction,
        onReply,
        onBeginEdit,
        onScrollToReply: scrollToReply,
        onOpenPicker: openPicker,
        onRedact,
        onRequestRedact: requestRedaction,
        canRedactOthers,
        editingEventId,
        editEmojiEntries: emojiEntries,
        editMembers,
        editMembersLoading,
        loadEditMembers,
        editMentionLabelMap,
        onCancelEdit,
        onSaveEdit,
    }), [
        readOnly, threadRootId, unconfirmedThreadEntryId, unconfirmedThreadRootId, threadCards, onOpenThread, permissions,
        canRedactOthers,
        requestRedaction,
        autoplayGifs,
        collapseImagesByDefault,
        clientId,
        editMembers,
        editMembersLoading,
        loadEditMembers,
        editMentionLabelMap,
        editingEventId,
        emojiEntries,
        emoticonMap,
        tagByUserId,
        isDirectRoom,
        showReadReceipts,
        onBeginEdit,
        onCancelEdit,
        onRedact,
        onReply,
        onSaveEdit,
        onToggleReaction,
        openPicker,
        previewMedia,
        previewUrls,
        autoLoadRemoteGifLinks,
        quickReactions,
        roomId,
        scrollToReply,
        showStateEvents,
    ]);

    useLayoutEffect(() => { onRenderReady?.(); }, [items, listItems, initialFillPending, onRenderReady]);
    const handleViewportReady = useCallback(() => {
        setViewportReadyPresentationKey((current) => current === presentationKey
            ? current
            : presentationKey);
    }, [presentationKey]);
    const handleFillStateSettled = useCallback(() => {
        setViewportReadyPresentationKey((current) => current === presentationKey
            ? current
            : presentationKey);
        setFillSettledPresentationKey((current) => current === presentationKey
            ? current
            : presentationKey);
    }, [presentationKey]);
    const liveDestinationPlacementPending = useLiveTimelineBottomPin({
        placementBlocked: presentationPending || initialFillPending || revealBlocked,
        isLiveTimeline: isLiveTimeline && !focusNavigation.current,
        presentationGeneration,
        pinBottomSync,
        followUpPinBottom,
        viewKey,
    });
    const initialPresentationPending = useInitialTimelinePresentation({
        destinationPlacementPending: liveDestinationPlacementPending,
        sourcePending: presentationPending || initialFillPending || positionBlocked || revealBlocked,
        presentationGeneration,
        viewKey,
    });
    const predecessorBanner = useTimelinePredecessorBanner({
        enabled: Boolean(predecessor),
        hitStart,
        initialPresentationPending,
        items,
        panelElementRef: panelElement,
        scrollPanelRef,
        viewKey,
    });
    const positionReady = !initialPresentationPending && !positionBlocked && !liveDestinationPlacementPending;
    const handleAutoRead = useCallback((targets: TimelineReadProgressTargets) => {
        if (!onReadInteraction || !targets.readReceiptEventId) return;
        // Passive auto-read advances m.read / m.read.private only; m.fully_read
        // remains deferred to useReadMarkerLeaveSync so the "NEW" divider stays pinned.
        return onReadInteraction({
            fullyReadEventId: null,
            readReceiptEventId: targets.readReceiptEventId,
        });
    }, [onReadInteraction]);
    const autoReadScopeKey = useMemo(
        () => JSON.stringify([clientId, roomId, threadRootId ?? null, viewKey, presentationGeneration]),
        [clientId, presentationGeneration, roomId, threadRootId, viewKey],
    );
    const effectiveAutoReadEnabled =
        Boolean(onReadInteraction)
        && (autoReadEnabled ?? (isLiveTimeline && !isViewingHistory && hitEnd))
        && positionReady
        && !presentationPending
        && !initialPresentationPending
        && !suspendRoomScroll
        && !validRequest;
    const { evaluateAutoRead, cancelAutoReadIfOutOfView } = useTimelineAutoRead({
        enabled: effectiveAutoReadEnabled,
        isWindowFocused: effectiveWindowFocused,
        onAutoRead: onReadInteraction ? handleAutoRead : undefined,
        onVisibleFullyReadChange,
        scrollPanelRef,
        scopeKey: autoReadScopeKey,
        eventById,
        items,
        eventsLength: events.length,
        showStateEvents,
        threadRootId,
        confirmedThreadReadIds,
    });
    useLayoutEffect(() => {
        viewportUpdatedCallbackRef.current = evaluateAutoRead;
        return () => {
            if (viewportUpdatedCallbackRef.current === evaluateAutoRead) {
                viewportUpdatedCallbackRef.current = null;
            }
        };
    }, [evaluateAutoRead]);
    const capturePosition = useDurableReadingPosition({ clientId, roomId, events, canFollowLatest: followBottom, threadRootId,
        positionBlocked: (readOnly && !threadRootId) || suspendRoomScroll || presentationPending || captureBlocked || !positionReady, scrollPanelRef });

    const scrollToUnreadDivider = useCallback(() => {
        const scrollNode = scrollPanelRef.current?.getScrollNode();
        const markerNode = scrollNode?.querySelector<HTMLElement>('[data-timeline-read-marker="true"]');
        if (markerNode) {
            if (typeof markerNode.scrollIntoView === "function") {
                markerNode.scrollIntoView({ behavior: "smooth", block: "start" });
            } else if (readMarker?.nextEventId) {
                scrollToEvent(readMarker.nextEventId, { smooth: true, verifyCenter: false });
            }
            scheduleViewportStateUpdate();
            return;
        }
        if (readMarker?.nextEventId && scrollToEvent(readMarker.nextEventId, { smooth: true, verifyCenter: false })) {
            scheduleViewportStateUpdate();
            return;
        }
        if (unreadMarkerNotice?.fullyReadEventId) {
            unreadMarkerNotice.onJumpToEvent(unreadMarkerNotice.fullyReadEventId);
        }
    }, [readMarker, scheduleViewportStateUpdate, scrollToEvent, unreadMarkerNotice]);

    const getVisibleReadTargets = useCallback((): TimelineReadProgressTargets | null => {
        const node = scrollPanelRef.current?.getScrollNode();
        if (!node) return null;
        return visibleReadProgressTargets(node, {
            acceptsFullyRead: acceptsVisibleFullyRead,
            acceptsReadReceipt: (id) => {
                const row = eventById.get(id);
                if (!row?.is_remote || row.is_redacted || row.content.type === "Encrypted") return false;
                return threadRootId
                    ? Boolean(confirmedThreadReadIds?.has(id) && (id === threadRootId || row.thread_root_event_id === threadRootId))
                    : !row.thread_root_event_id;
            },
        });
    }, [acceptsVisibleFullyRead, confirmedThreadReadIds, eventById, threadRootId]);

    useImperativeHandle(ref, () => ({
        readVisible,
        getVisibleReadTargets,
        captureReadingPosition: capturePosition,
        isAtBottom: () => scrollPanelRef.current?.isAtBottom() ?? false,
        getViewportAnchor: () => {
            const panel = scrollPanelRef.current;
            const node = panel?.getScrollNode();
            if (!panel || !node) return null;
            const restored = panel.getScrollState().viewportAnchor;
            return readViewportAnchor(node, false, restored?.awaitingNewer ? undefined : restored, threadRootId);
        },
        restoreViewportAnchor: ({ eventId, viewportOffset }, purpose) =>
            scrollPanelRef.current?.restoreViewportAnchor(eventId, viewportOffset, purpose) ?? false,
        findRow,
        scrollToBottom,
        scrollToEvent,
    }), [capturePosition, findRow, getVisibleReadTargets, readVisible, scrollToBottom, scrollToEvent, threadRootId]);

    const handleScroll = useCallback((_event: UIEvent<HTMLDivElement>) => {
        if (pickerState) closePicker();
        cancelAutoReadIfOutOfView();
        observeViewportScroll();
        scheduleViewportStateUpdate();
        capturePosition();
        onViewportScroll?.();
    }, [cancelAutoReadIfOutOfView, capturePosition, closePicker, observeViewportScroll, onViewportScroll, pickerState, scheduleViewportStateUpdate]);

    useLayoutEffect(() => {
        onPositionReady?.(positionReady);
        if (positionReady) scheduleViewportStateUpdate();
    }, [onPositionReady, positionReady, scheduleViewportStateUpdate]);
    const showInitialLoadingIndicator = useDelayedTrue(
        initialPresentationPending && !suppressLoadingIndicator,
        INITIAL_TIMELINE_LOADING_INDICATOR_DELAY_MS,
    );
    const showLoadOlderNotice =
        !initialPresentationPending
        && !suppressLoadingIndicator
        && !hitStart
        && !backPaginating
        && paginationEnabled
        && !suspendRoomScroll
        && backwardFillPaused;
    const showLiveJumpToPresent = useDelayedTrue(
        !presentationPending
        && !isViewingHistory
        && !liveDestinationPlacementPending
        && isFarFromBottom,
        JUMP_TO_PRESENT_STABILITY_DELAY_MS,
    );

    const firstCommitMarkedKeyRef = useRef<string | null>(null);
    const settledMarkedKeyRef = useRef<string | null>(null);
    const roomSwitchMarkKey = `${presentationGeneration}:${roomId}:${viewKey}`;

    useLayoutEffect(() => {
        if (items.length === 0 && initialPresentationPending) return;
        if (firstCommitMarkedKeyRef.current === roomSwitchMarkKey) return;
        firstCommitMarkedKeyRef.current = roomSwitchMarkKey;
        markRoomSwitchPhase("timeline-first-commit", {
            ...currentRoomSwitchIdentity(roomId),
            generation: presentationGeneration,
            roomId,
            rowCount: items.length,
        });
    }, [initialPresentationPending, items.length, presentationGeneration, roomId, roomSwitchMarkKey]);

    useEffect(() => {
        if (initialPresentationPending) return;
        if (settledMarkedKeyRef.current === roomSwitchMarkKey) return;
        settledMarkedKeyRef.current = roomSwitchMarkKey;
        markRoomSwitchPhase("timeline-settled", {
            ...currentRoomSwitchIdentity(roomId),
            generation: presentationGeneration,
            roomId,
            rowCount: items.length,
        });
    }, [initialPresentationPending, items.length, presentationGeneration, roomId, roomSwitchMarkKey]);

    return (
        <div
            ref={panelElement}
            tabIndex={-1}
            className="relative min-h-0 flex-1 [contain:layout_paint_style]"
            aria-busy={initialPresentationPending}
            {...usernameGroupHover}
            {...interactionProps}
            data-timeline-presentation-count={items.length}
            data-timeline-presentation-settled={initialPresentationPending ? "false" : "true"}
        >
            <div
                aria-hidden={initialPresentationPending ? "true" : undefined}
                className={cn(
                    "absolute inset-0 motion-reduce:transition-none",
                    initialPresentationPending
                        ? "pointer-events-none opacity-0 transition-none"
                        : "opacity-100 transition-opacity duration-100 ease-out",
                )}
                data-timeline-content-layer
                inert={initialPresentationPending || undefined}
            >
                <ScrollPanel
                    key={viewKey}
                    ref={scrollPanelRef}
                    className="h-full select-text overflow-y-auto [overflow-anchor:none]"
                    fillEnabled={fillEnabled}
                    threadRootId={threadRootId}
                    presentationGeneration={presentationGeneration}
                    listClassName="m-0 list-none p-0 pb-4"
                    onFillRequest={handleFillRequest}
                    onFillStateSettled={handleFillStateSettled}
                    onViewportReady={handleViewportReady}
                    onScroll={handleScroll}
                    onUnfillRequest={handleUnfillRequest}
                    startAtBottom={followBottom && !focusNavigation.current}
                    stickyBottom={followBottom && !suspendRoomScroll}
                >
                    {showBackPaginationSpinner && <TimelineSpinner position="top" />}
                    {showLoadOlderNotice && visibleEventCount > 0 && (
                        <TimelineLoadOlderNotice
                            variant="top"
                            onLoadOlder={requestManualBackwardFill}
                        />
                    )}
                    <MessagePanel
                        eventById={eventById}
                        hasPredecessor={Boolean(predecessor)}
                        highlightedEventId={highlightedEventId}
                        hitStart={hitStart}
                        ignoredUserIds={ignoredUserIds}
                        items={displayItems}
                        pickerEventId={pickerState?.eventId ?? null}
                        sharedProps={sharedProps}
                        showStateEvents={showStateEvents}
                    />
                    {showForwardPaginationSpinner && <TimelineSpinner position="bottom" />}
                </ScrollPanel>
            </div>

            {predecessor && (
                <TimelinePredecessorBanner
                    bannerRef={predecessorBanner.bannerRef}
                    initialPresentationPending={initialPresentationPending}
                    predecessor={predecessor}
                    visible={predecessorBanner.startMarkerVisible}
                />
            )}

            {(showUnreadMarkerNotice || showUnreadThreadsNotice) && !initialPresentationPending && (
                <div
                    className={cn(
                        "pointer-events-none absolute inset-x-0 z-10 flex flex-col items-center gap-1.5",
                        predecessorBanner.startMarkerVisible
                            ? "top-[calc(var(--timeline-predecessor-banner-height,2.25rem)+0.75rem)]"
                            : "top-3",
                    )}
                    data-timeline-top-notices=""
                    data-offset-predecessor={predecessorBanner.startMarkerVisible ? "true" : undefined}
                >
                    {showUnreadMarkerNotice && unreadMarkerNotice && (
                        <UnreadMarkerNotice
                            offsetForPredecessorBanner={predecessorBanner.startMarkerVisible}
                            onJump={scrollToUnreadDivider}
                            onMarkAsRead={unreadMarkerNotice.onMarkAsRead}
                        />
                    )}
                    {showUnreadThreadsNotice && (
                        <UnreadThreadsNotice
                            count={offViewUnreadThreads.length}
                            hasMention={offViewUnreadThreads.some((entry) => entry.hasMention)}
                            offsetForPredecessorBanner={predecessorBanner.startMarkerVisible}
                            stacked
                            onOpen={handleOpenUnreadThreadsNotice}
                            onDismiss={handleDismissUnreadThreadsNotice}
                        />
                    )}
                </div>
            )}

            <TimelineLoadingOverlay visible={showInitialLoadingIndicator} />

            {showLoadOlderNotice && visibleEventCount === 0 && (
                <TimelineLoadOlderNotice
                    variant="empty"
                    onLoadOlder={requestManualBackwardFill}
                />
            )}

            {!readOnly && !initialPresentationPending && (isViewingHistory || showLiveJumpToPresent) && (
                <JumpToPresentNotice onClick={isViewingHistory ? onJumpToPresent : scrollToBottom} />
            )}

            <ReactionPickerOverlay
                clientId={clientId}
                pickerState={pickerState}
                emojiEntries={emojiEntries}
                onSelect={selectReaction}
            />
            <ReadReceiptPopoverHost
                clientId={clientId}
                roomId={roomId}
                threadRootId={threadRootId}
                showReadReceipts={showReadReceipts}
            />
            <MessageDeleteDialog
                request={validRequest}
                canConfirm={canConfirm}
                onReturnFocus={restoreRedactionFocus}
                onOpenChange={handleRedactionDialogOpenChange}
                onConfirm={handleConfirmRedaction}
            />
        </div>
    );
});
