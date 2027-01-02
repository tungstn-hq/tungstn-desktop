/**
 * Chat view — coordinator that wires stores to the room header, message list,
 * and composer. Navigation and store subscriptions live here; rendering logic
 * lives in the child components.
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import { fetchReplyDetails } from "@/core/bridge/rooms";
import {
    useTimelineRoomActions,
    useTimelineRoomViewState,
    useTimelineSyncLocalMessageTimeoutsAction,
} from "@/features/timeline/state/timeline-store-access";
import { useClientStore } from "@/stores/client-store";
import { useIgnoredUserIds } from "@/stores/ignored-users-store";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";
import { useTypingStore } from "@/stores/typing-store";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useWindowActive } from "@/hooks/use-window-active";
import { useMediaQuery } from "@/hooks/use-media-query";
import { RoomHeader, type RoomHeaderVariant } from "./room-header";
import { TimelinePanel, type TimelinePanelHandle, type TimelinePredecessor, type TimelineUnreadThreadsNotice, type UnreadThreadNoticeItem } from "../messages/timeline-panel";
import { isFocusTargetAtTimelineTail } from "../messages/initial-timeline-presentation";
import { useTimelineReadMarker } from "../messages/use-timeline-read-marker";
import { Composer, type ComposerHandle } from "../composer/composer";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { useRoomPowerLevelTags } from "@/features/room-members";
import { useChatThread } from "./hooks/use-chat-thread";
import { useResolvedEventNavigation } from "./hooks/use-event-navigation";
import { projectThreadRoots } from "./thread-room-projection";
import { useRoomThreads } from "./hooks/use-room-threads";
import { useThreadCardUpdates } from "./hooks/use-thread-card-updates";
import { openConversation, openFocusedEvent, registerVisitView, useNavigationStore } from "@/features/navigation";
import { readPosition } from "../../state/reading-position";
import { RoomPinsPanel } from "./room-pins-panel";
import { RoomPinsProvider } from "./room-pin-actions";
import { RoomSidePanel } from "./room-side-panel";
import { RoomThreadsPanel } from "./room-threads-panel";
import { ThreadPane } from "./thread-pane";
import { UserMenuRoomContext } from "@/components/user-context-menu";
import { ChatMembersPanels } from "./chat-members-panels";
import { InvitedRoomView } from "./invited-room-view";
import { RoomUpgradeBanner, useRoomReplacementAction } from "@/features/rooms";
import { useTimelineLifecycle } from "./hooks/use-timeline-lifecycle";
import { useReadMarkerLeaveSync } from "./hooks/use-read-marker-leave-sync";
import { useRoomReadControls } from "./hooks/use-room-read-controls";
import { useTimelineReadReceipts } from "./hooks/use-timeline-read-receipts";
import { useDirectVoiceCallControls } from "./hooks/use-direct-voice-call-controls";
import { useTimelineReplyState } from "./hooks/use-timeline-reply-state";
import { useTimelineEmoticonState } from "./hooks/use-timeline-emoticon-state";
import { useTimelineEventMap } from "./hooks/use-timeline-event-map";
import { useMessageSearchState } from "./hooks/use-message-search-state";
import { useRoomMessageActions } from "./hooks/use-room-message-actions";
import { useTimelineFocusRequest } from "./hooks/use-timeline-focus-request";
import { useTimelineJumpToPresent } from "./hooks/use-timeline-jump-to-present";
import { useTimelineMessageEditing } from "./hooks/use-timeline-message-editing";
import { useTypingIndicatorState } from "./hooks/use-typing-indicator-state";
import { MessageSearchSheet } from "./message-search";
import { TimelineFileDropOverlay } from "./timeline-file-drop-overlay";
import { TypingIndicatorOverlay } from "./typing-indicator-overlay";
import { useTimelineFileDrop } from "./hooks/use-timeline-file-drop";
import { useTimelineLocalMessageTimeouts } from "./hooks/use-timeline-local-message-timeouts";
import { buildSendSafeCustomEmojiMap } from "../../model/composer-mentions";
import { buildTypingKnownUsers } from "./typing-known-users";
import { SendFailureRemediationCoordinator } from "../../send-remediation/coordinator";
import { markRoomSwitchPhase } from "@/core/performance/room-switch-performance";

const EMPTY_TYPING: string[] = [];
const EMPTY_DISMISSED_THREADS: ReadonlyMap<string, string> = new Map();
const MEMBERS_SIDEBAR_DESKTOP_QUERY = "(min-width: 1024px)";

export interface ChatViewProps {
    roomId: string;
    onOpenRoomSettings: (roomId: string) => void;
    memberListMode?: "sidebar" | "compact-top";
    headerVariant?: RoomHeaderVariant;
    onClosePanel?: () => void;
    presentationGeneration?: number;
}

const MAIN_READ_SCOPE = { kind: "room" } as const;

function isRoomFileDropTarget(target: EventTarget | null) {
    return !(target instanceof Element && target.closest("[data-room-side-panel]"));
}

export function ChatView({
    roomId,
    onOpenRoomSettings,
    memberListMode = "sidebar",
    headerVariant = "default",
    onClosePanel,
    presentationGeneration = 0,
}: ChatViewProps) {
    const { t } = useTranslation();
    const activeClientId = useClientStore((s) => s.activeClientId);
    const rooms = useRoomStore((s) => s.rooms);
    const setActiveRoom = useRoomStore((s) => s.setActiveRoom);
    const room = useMemo(() => rooms.find((r) => r.client_id === activeClientId && r.room_id === roomId), [activeClientId, rooms, roomId]);
    const successorRoom = useMemo(
        () => room?.upgrade.successor_room_id
            ? (rooms.find((entry) => entry.client_id === room.client_id && entry.room_id === room.upgrade.successor_room_id) ?? null)
            : null,
        [room, rooms],
    );
    const predecessorRoomId = room?.upgrade.predecessor_room_id
        && room.upgrade.predecessor_room_id !== room.room_id
        ? room.upgrade.predecessor_room_id
        : null;
    const predecessorRoom = useMemo(
        () => predecessorRoomId && room
            ? (rooms.find((entry) => entry.client_id === room.client_id && entry.room_id === predecessorRoomId) ?? null)
            : null,
        [predecessorRoomId, room, rooms],
    );
    const clientId = room?.client_id ?? "";
    const canOpenPredecessor =
        predecessorRoom?.membership === "Joined" || predecessorRoom?.membership === "Invited";
    const handleOpenPredecessor = useCallback(() => {
        if (!clientId || !predecessorRoomId || !canOpenPredecessor) return;
        openConversation(clientId, predecessorRoomId, undefined, "room");
    }, [canOpenPredecessor, clientId, predecessorRoomId]);
    const timelinePredecessor = useMemo<TimelinePredecessor | undefined>(() => {
        if (!predecessorRoomId) return undefined;
        return { onOpen: canOpenPredecessor ? handleOpenPredecessor : null };
    }, [canOpenPredecessor, handleOpenPredecessor, predecessorRoomId]);
    const voiceCallControls = useDirectVoiceCallControls({ clientId, room, roomId });
    const ownProfile = useClientStore((s) => s.myProfile);
    const ownUserId = activeClientId === clientId ? ownProfile?.user_id ?? null : null;

    const {
        items,
        events,
        revealRevision,
        revealReady,
        openError,
        generation,
        fullyReadEventId,
        isMarkedUnread: timelineIsMarkedUnread,
        renderItems,
        renderEvents,
        isRefreshing,
        presentationPending,
        backPaginating,
        forwardPaginating,
        hitStart,
        hitEnd,
        mode: timelineMode,
        isViewingHistory,
        focusedEventId,
        viewKey: timelineViewKey,
        focusRequest: pendingFocusRequest,
    } = useTimelineRoomViewState(clientId, roomId);
    const {
        openTimeline,
        openTimelineAroundEvent,
        closeTimeline,
        paginateBackward,
        paginateForward,
        unpaginateAroundScrollToken,
        revealLoadedEvent,
        requestEventFocus,
        clearEventFocusRequest,
        redactMessage,
    } = useTimelineRoomActions();
    const syncLocalMessageTimeouts = useTimelineSyncLocalMessageTimeoutsAction();

    const developerMode = usePreference<boolean>(preferenceKeys.developerMode, false);
    const autoplayGifs = usePreference<boolean>(preferenceKeys.autoplayGifs, false);
    const collapseImagesByDefault = usePreference<boolean>(
        preferenceKeys.collapseImagesByDefault,
        false,
    );

    const typingUsers = useTypingStore((s) => s.typingUsers[roomId] ?? EMPTY_TYPING);
    const ignoredUserIds = useIgnoredUserIds(clientId);
    const visibleTypingUsers = useMemo(
        () => typingUsers.filter((userId) => !ignoredUserIds.has(userId)),
        [ignoredUserIds, typingUsers],
    );
    const typingIndicator = useTypingIndicatorState(visibleTypingUsers);
    const previewMediaInPrivateRooms = usePreference<boolean>(
        preferenceKeys.previewMediaInPrivateRooms,
        true,
    );
    const previewMediaInPublicRooms = usePreference<boolean>(
        preferenceKeys.previewMediaInPublicRooms,
        true,
    );
    const urlPreviewsEnabled = usePreference<boolean>(
        preferenceKeys.urlPreviewInEncryptedChats,
        false,
    );
    const autoLoadRemoteGifLinks = usePreference<boolean>(
        preferenceKeys.autoLoadRemoteGifLinks,
        false,
    );
    const isDesktopMembersLayout = useMediaQuery(MEMBERS_SIDEBAR_DESKTOP_QUERY);
    const isWindowFocused = useWindowActive();
    const readReceipts = usePreference<boolean>(
        clientId ? preferenceKeys.accountPrivacyReadReceipts(clientId) : "account.none.privacy.read_receipts",
        true,
    );
    const showReadReceipts = usePreference<boolean>(
        clientId ? preferenceKeys.accountPrivacyShowReadReceipts(clientId) : "account.none.privacy.show_read_receipts",
        true,
    );
    const effectiveShowReadReceipts =
        !showReadReceipts.isLoading && !showReadReceipts.loadFailed && showReadReceipts.value;
    const markRead = usePreference<boolean>(
        clientId ? preferenceKeys.accountPrivacyMarkRead(clientId) : "account.none.privacy.mark_read",
        true,
    );
    const membersSidebarOpen = usePreference<boolean>(preferenceKeys.membersSidebarOpen, false);
    const { replyingTo, handleReply, handleClearReply } = useTimelineReplyState(roomId);
    const { effectiveEmoticons, renderEmoticonMap } = useTimelineEmoticonState({
        clientId,
        roomId,
    });
    const { tagByUserId } = useRoomPowerLevelTags(clientId, roomId, {
        enabled: Boolean(room && !room.is_direct),
    });
    const sendSafeCustomEmoji = useMemo(
        () => buildSendSafeCustomEmojiMap(effectiveEmoticons.emojiEntries),
        [effectiveEmoticons.emojiEntries],
    );

    const roomMainRef = useRef<HTMLDivElement>(null);
    const timelinePanelRef = useRef<TimelinePanelHandle>(null);
    const thread = useChatThread(clientId, roomId, generation, !isRefreshing,
        timelinePanelRef, renderItems, isDesktopMembersLayout, revealLoadedEvent);
    const visit = useNavigationStore(s => s.entries[s.cursor]);
    const directory = visit?.clientId === clientId && visit.destination.kind === "room" && visit.destination.roomId === roomId
        ? visit.directory : undefined;
    const setDirectory = (kind?: "threads" | "pins") =>
        useNavigationStore.getState().updateVisit(clientId, roomId, { directory: kind, pinEventId: undefined, panelScroll: 0 });
    const pinsList = useRef<HTMLOListElement>(null);
    const pinsButton = useRef<HTMLButtonElement>(null);
    const listButton = useRef<HTMLButtonElement>(null);
    const scopeKey = JSON.stringify([clientId, roomId]);
    const canList = generation !== undefined && !isRefreshing;
    const listOpen = canList && directory === "threads";
    const pinsOpen = directory === "pins";
    const pinsVisible = pinsOpen && !thread.active;
    function closeList() {
        setDirectory();
        const button = pinsOpen ? pinsButton.current : listButton.current;
        requestAnimationFrame(() => { if (button?.isConnected) button.focus({ preventScroll: true }); });
    }
    function closeSidePanel() {
        if (thread.active) thread.close();
        if (pinsOpen || listOpen) closeList();
    }
    const composerRef = useRef<ComposerHandle>(null);
    const handleTimelineFilesDropped = useCallback((files: File[]) => {
        composerRef.current?.addAttachmentFiles(files);
    }, []);
    const roomMessageActions = useRoomMessageActions({
        clientId,
        redactMessage,
        roomId,
        upgraded: Boolean(room?.upgrade.successor_room_id),
    });
    const { composerAccess } = roomMessageActions;
    const replacementAction = useRoomReplacementAction({
        clientId,
        successorRoomId: room?.membership === "Joined" ? room.upgrade.successor_room_id : null,
        successorRoom,
    });
    const fileDragActive = useTimelineFileDrop({
        acceptsTarget: isRoomFileDropTarget,
        enabled: room?.membership === "Joined" && composerAccess === "writable",
        onFilesDropped: handleTimelineFilesDropped,
    });
    const messageEditing = useTimelineMessageEditing({
        clientId,
        events,
        hitEnd,
        onClearReply: handleClearReply,
        openTimeline,
        ownUserId,
        canEdit: Boolean(roomMessageActions.permissions?.can_send_message),
        roomId,
        sendSafeCustomEmoji,
        timelinePanelRef,
    });

    const eventById = useTimelineEventMap(events);
    const openThreadRootId = thread.active?.target.scope.root_event_id;
    const roomThreads = useRoomThreads(clientId, roomId, eventById, {
        enabled: room?.membership === "Joined" && canList,
        ownUserId,
        ignoredUserIds,
        seedFromLoaded: true,
    });
    const unreadThreadRows = useMemo(
        () => roomThreads.state.rows.filter((row) => row.hasUnread),
        [roomThreads.state.rows],
    );
    const unreadThreadCount = unreadThreadRows.length;
    const hasUnreadThreadMention = useMemo(
        () => unreadThreadRows.some((row) => row.hasMention),
        [unreadThreadRows],
    );
    const unreadThreadMap = useMemo(() => {
        const map = new Map<string, { hasMention: boolean }>();
        for (const row of unreadThreadRows) {
            map.set(row.rootId, { hasMention: Boolean(row.hasMention) });
        }
        return map;
    }, [unreadThreadRows]);
    const [dismissedUnreadThreadsByRoom, setDismissedUnreadThreadsByRoom] = useState<
        ReadonlyMap<string, ReadonlyMap<string, string>>
    >(() => new Map());
    const hasActiveThread = Boolean(thread.active);
    const closeActiveThread = thread.close;
    const openThreadsDrawer = useCallback(() => {
        if (hasActiveThread) closeActiveThread();
        useNavigationStore.getState().updateVisit(clientId, roomId, { directory: "threads", pinEventId: undefined, panelScroll: 0 });
    }, [clientId, closeActiveThread, hasActiveThread, roomId]);
    const dismissUnreadThreadsNotice = useCallback((entries: readonly UnreadThreadNoticeItem[]) => {
        setDismissedUnreadThreadsByRoom((previous) => {
            const nextRoom = new Map(previous.get(scopeKey));
            for (const entry of entries) nextRoom.set(entry.rootId, entry.activityKey);
            const next = new Map(previous);
            next.set(scopeKey, nextRoom);
            return next;
        });
    }, [scopeKey]);
    const threadsDrawerVisible = listOpen && !thread.active;
    const unreadThreadsNotice = useMemo<TimelineUnreadThreadsNotice | undefined>(() => {
        if (!canList || threadsDrawerVisible || unreadThreadRows.length === 0) return undefined;
        const candidateThreads = unreadThreadRows
            .filter((row) => row.rootId !== openThreadRootId)
            .map((row) => {
                const latestEventId = roomThreads.state.latestEventIds?.get(row.rootId)
                    ?? (row.latestReply && row.latestReply.timestamp >= row.latestActivity ? row.latestReply.eventId : "");
                return {
                    rootId: row.rootId,
                    activityKey: `${latestEventId}:${row.latestActivity}`,
                    hasMention: Boolean(row.hasMention),
                };
            });
        if (candidateThreads.length === 0) return undefined;
        return {
            threads: candidateThreads,
            dismissedByRoot: dismissedUnreadThreadsByRoom.get(scopeKey) ?? EMPTY_DISMISSED_THREADS,
            onOpenThread: thread.open,
            onOpenList: openThreadsDrawer,
            onDismiss: dismissUnreadThreadsNotice,
        };
    }, [
        canList,
        dismissedUnreadThreadsByRoom,
        dismissUnreadThreadsNotice,
        openThreadRootId,
        openThreadsDrawer,
        roomThreads.state.latestEventIds,
        scopeKey,
        thread.open,
        threadsDrawerVisible,
        unreadThreadRows,
    ]);
    const timelineReady = useTimelineLifecycle({
        clientId,
        roomId,
        enabled: room?.membership === "Joined",
        openTimeline,
        closeTimeline,
    });
    const focusedThread = useResolvedEventNavigation({
        clientId, roomId, generation, ready: timelineReady && !isRefreshing,
        openThread: thread.openFocused, focusMain: requestEventFocus,
        clearFocus: clearEventFocusRequest,
    });
    const activeFocusRequest = focusedThread ? undefined : pendingFocusRequest;
    const updatedCards = useThreadCardUpdates(clientId, roomId, generation ?? 0, Boolean(clientId) && generation !== undefined,
        renderItems, openThreadRootId, ignoredUserIds);
    const threadProjection = useMemo(() => projectThreadRoots(renderItems,
        ignoredUserIds, activeFocusRequest?.restoreLatest ? null : activeFocusRequest?.eventId ?? focusedEventId,
        thread.unavailable, messageEditing.editingEventId, openThreadRootId, updatedCards, unreadThreadMap),
    [renderItems, ignoredUserIds, activeFocusRequest, focusedEventId, thread.unavailable, messageEditing.editingEventId, openThreadRootId, updatedCards, unreadThreadMap]);

    const warmRestoreLatestAtBottom = useMemo(() => Boolean(
        !presentationPending
        && timelineMode.kind === "live"
        && !isViewingHistory
        && activeFocusRequest?.restoreLatest === true
        && !activeFocusRequest.exact
        && isFocusTargetAtTimelineTail({
            items: threadProjection.items,
            events: renderEvents,
            targetEventId: activeFocusRequest.eventId,
            showStateEvents: developerMode.value,
            ignoredUserIds,
        }),
    ), [
        activeFocusRequest,
        developerMode.value,
        ignoredUserIds,
        isViewingHistory,
        presentationPending,
        renderEvents,
        threadProjection.items,
        timelineMode.kind,
    ]);
    const isLocalFullyReadRef = useRef<(eventId: string) => boolean>(() => false);
    const isLocalFullyRead = useCallback((eventId: string) => isLocalFullyReadRef.current(eventId), []);
    const readMarkerReady = timelineReady && !isRefreshing && !presentationPending && !openError;
    const { readMarker, dismissReadMarker } = useTimelineReadMarker({
        clientId,
        roomId,
        items,
        ready: readMarkerReady,
        isWindowFocused,
        fullyReadEventId,
        isLocalFullyRead,
        ownUserId,
        showStateEvents: developerMode.value,
        ignoredUserIds,
    });
    useTimelineLocalMessageTimeouts(syncLocalMessageTimeouts);
    const [renderRevision, setRenderRevision] = useState(0);
    const handleRenderReady = useCallback(() => setRenderRevision((value) => value + 1), []);
    const focus = useTimelineFocusRequest({
        clearEventFocusRequest,
        clientId,
        events,
        windowItems: renderItems,
        renderedItems: threadProjection.items,
        atLiveEnd: !isViewingHistory,
        isRefreshing: isRefreshing || !timelineReady,
        revealRevision, revealReady, renderRevision, showStateEvents: developerMode.value, ignoredUserIds,
        openTimelineAroundEvent,
        revealLoadedEvent,
        roomId,
        pendingFocusRequest: activeFocusRequest,
        timelinePanelRef,
    });
    const [positionReady, setPositionReady] = useState(false);
    const messageSearch = useMessageSearchState({
        clientId,
        roomId,
    });
    // Fail closed when privacy preference lookups fail: never leak public m.read
    // receipts if read_receipts failed to load, and never run automatic read
    // writes if mark_read failed to load.
    const effectivePublicReadReceipt =
        !readReceipts.isLoading && !readReceipts.loadFailed && readReceipts.value;
    const readPreferencesReady =
        activeClientId === clientId
        && markRead.value
        && !markRead.isLoading
        && !markRead.loadFailed
        && !readReceipts.isLoading;
    const compactListBlocksMain = listOpen && !isDesktopMembersLayout;
    const receiptsEnabled =
        !pinsVisible
        && !compactListBlocksMain
        && !thread.ownsReading
        && !messageSearch.open
        && readPreferencesReady
        && timelineReady
        && positionReady
        && !isRefreshing
        && !openError
        && !focus.failed
        && !focus.unavailable
        && !pendingFocusRequest
        && !presentationPending;
    const unreadState = useNotificationStore((state) => (
        clientId ? state.roomUnread[roomUnreadKey(clientId, roomId)] : undefined
    ));
    const hasRoomUnreadActivity =
        (unreadState?.unread ?? room?.unread_count ?? 0) > 0
        || (unreadState?.highlights ?? room?.highlight_count ?? 0) > 0
        || room?.is_marked_unread === true
        || timelineIsMarkedUnread;
    const {
        onVisibleFullyReadChange,
        flushPendingReadMarker,
        fullyReadTracker,
    } = useReadMarkerLeaveSync({
        canRecord: receiptsEnabled && !isViewingHistory && isWindowFocused,
        markReadAllowed: readPreferencesReady,
        clientId,
        roomId,
        items,
        readMarker,
        fullyReadEventId,
        showStateEvents: developerMode.value,
    });
    useLayoutEffect(() => {
        isLocalFullyReadRef.current = fullyReadTracker.wasLocallySent;
    }, [fullyReadTracker]);
    const markReadProgress = useTimelineReadReceipts({
        enabled: receiptsEnabled && !isViewingHistory,
        isWindowFocused,
        scope: MAIN_READ_SCOPE,
        generation,
        publicReadReceipt: effectivePublicReadReceipt,
        clientId,
        roomId,
        events,
        fullyReadTracker,
    });
    const handleRequestEventFocus = useCallback((eventId: string) => {
        if (!clientId) return;
        requestEventFocus(clientId, roomId, eventId);
    }, [clientId, requestEventFocus, roomId]);
    const {
        handleMessageSent,
        unreadMarkerNotice,
    } = useRoomReadControls({
        clientId,
        roomId,
        generation,
        ownUserId,
        isJoinedRoom: room?.membership === "Joined",
        items,
        events,
        ready: readMarkerReady,
        isViewingHistory,
        readMarker,
        fullyReadEventId,
        hasRoomUnreadActivity,
        isRoomMarkedUnread: room?.is_marked_unread === true || timelineIsMarkedUnread,
        unreadThreadCount,
        threadsResolved: roomThreads.state.source !== undefined,
        readPreferencesReady,
        publicReadReceipt: effectivePublicReadReceipt,
        readReceiptsLoading: readReceipts.isLoading,
        readReceiptsLoadFailed: readReceipts.loadFailed,
        escapeBlocked:
            messageSearch.open
            || Boolean(replyingTo)
            || Boolean(messageEditing.editingEventId)
            || Boolean(thread.active)
            || listOpen
            || pinsVisible,
        mainContainerRef: roomMainRef,
        timelinePanelRef,
        fullyReadTracker,
        flushPendingReadMarker,
        markReadProgress,
        dismissReadMarker,
        onJumpToEvent: handleRequestEventFocus,
    });

    const handleJumpToPresent = useTimelineJumpToPresent({
        clientId, roomId, isViewingHistory, openError, openTimeline,
        clearUnavailable: focus.clearUnavailable, timelinePanelRef,
    });


    useLayoutEffect(() => registerVisitView(clientId, roomId, () => {
        const position = timelinePanelRef.current?.captureReadingPosition?.() ?? readPosition(clientId, roomId);
        const threadRootId = thread.active?.target.scope.root_event_id;
        return {
            position,
            directory,
            panelScroll: pinsVisible ? pinsList.current?.scrollTop : messageSearch.open
                ? document.querySelector<HTMLElement>("[data-search-scroll]")?.scrollTop : undefined,
            search: messageSearch.open ? { query: messageSearch.query, mode: messageSearch.mode } : undefined,
            threadRootId,
            threadPosition: threadRootId ? readPosition(clientId, roomId, threadRootId) : undefined,
        };
    }), [clientId, roomId, directory, pinsVisible, messageSearch.open, messageSearch.query, messageSearch.mode, thread.active]);

    const knownUsers = useMemo(
        () => buildTypingKnownUsers({
            events,
            members: messageEditing.editMembers,
            ownProfile: activeClientId === clientId ? ownProfile : null,
        }),
        [activeClientId, clientId, messageEditing.editMembers, events, ownProfile],
    );

    const composerReadyMarkedKeyRef = useRef<string | null>(null);

    useLayoutEffect(() => {
        markRoomSwitchPhase("room-chrome-committed", {
            generation: presentationGeneration,
            roomId,
        });
    }, [presentationGeneration, roomId]);

    const composerReady = room?.membership === "Joined" && composerAccess !== "checking";

    useLayoutEffect(() => {
        if (!composerReady) return;
        const markKey = `${presentationGeneration}:${roomId}`;
        if (composerReadyMarkedKeyRef.current === markKey) return;
        composerReadyMarkedKeyRef.current = markKey;
        markRoomSwitchPhase("composer-ready", {
            generation: presentationGeneration,
            roomId,
        });
    }, [composerReady, presentationGeneration, roomId]);

    // ── Render ────────────────────────────────────────────────

    if (!room) {
        return (
            <div className="flex flex-1 items-center justify-center">
                <p className="text-sm text-muted-foreground">
                    {t("timeline.chat.roomNotFound", { defaultValue: "Room not found" })}
                </p>
            </div>
        );
    }

    if (room.membership === "Invited") {
        return (
            <InvitedRoomView
                room={room}
                onDeclined={() => setActiveRoom(null)}
                onOpenRoomSettings={onOpenRoomSettings}
            />
        );
    }

    if (room.membership !== "Joined") {
        return <div role="status" className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">{t("inbox.unavailable", { defaultValue: "That conversation is no longer available." })}</div>;
    }

    const previewMedia = room.is_direct || room.is_encrypted
        ? previewMediaInPrivateRooms.value
        : previewMediaInPublicRooms.value;
    const compactMembersOpen = membersSidebarOpen.value
        && Boolean(clientId)
        && (memberListMode === "compact-top" || !isDesktopMembersLayout);
    const sidebarMembersAvailable = Boolean(clientId)
        && memberListMode === "sidebar"
        && isDesktopMembersLayout
        && !thread.active
        && !listOpen
        && !pinsVisible;
    const sidebarMembersOpen = membersSidebarOpen.value && sidebarMembersAvailable;
    const isVoicePanel = headerVariant === "voice-panel";
    const compactMembersClassName = memberListMode === "compact-top" ? "" : "lg:hidden";
    return (
        <RoomPinsProvider clientId={clientId} roomId={roomId} canEdit={Boolean(roomMessageActions.permissions?.can_pin_events)}
            panelOpen={pinsOpen} panelVisible={pinsVisible}>
        <UserMenuRoomContext.Provider value={roomId}>
        <UserInfoPopoverProvider>
            <SendFailureRemediationCoordinator
                clientId={clientId}
                roomId={roomId}
                events={events}
            >
                <div className="relative flex h-full min-w-0 flex-1 overflow-hidden">
                <div ref={roomMainRef} data-room-main="" className="relative flex min-w-0 flex-1 flex-col"
                    inert={(Boolean(thread.active) || listOpen || pinsVisible) && (isVoicePanel || !isDesktopMembersLayout) || undefined}
                    onFocusCapture={() => thread.setOwnsReading(false)}
                    onPointerDownCapture={() => thread.setOwnsReading(false)}>
                    <RoomHeader
                        room={room}
                        variant={headerVariant}
                        showMembers={membersSidebarOpen.value}
                        searchActive={messageSearch.open}
                        searchQuery={messageSearch.query}
                        onToggleMembers={() => void membersSidebarOpen.setValue(!membersSidebarOpen.value)}
                        onOpenSettings={() => onOpenRoomSettings(roomId)}
                        onClosePanel={onClosePanel}
                        onSearchQueryChange={messageSearch.handleQueryChange}
                        onSearchSubmit={messageSearch.handleSubmit}
                        onSearchClose={messageSearch.handleClose}
                        pins={{ open: pinsVisible, button: pinsButton, toggle: () => {
                            if (pinsVisible) { closeList(); return; }
                            if (thread.active) thread.close();
                            setDirectory("pins");
                        } }}
                        threads={{
                            open: listOpen || Boolean(thread.active),
                            disabled: !canList,
                            button: listButton,
                            unreadCount: unreadThreadCount,
                            hasMention: hasUnreadThreadMention,
                            toggle: () => {
                                if (!canList) return;
                                if (listOpen && !thread.active) { closeList(); return; }
                                if (thread.active) thread.close();
                                setDirectory("threads");
                            },
                        }}
                        voiceCallControls={isVoicePanel ? undefined : voiceCallControls}
                    />
                    <ChatMembersPanels
                        clientId={clientId}
                        roomId={roomId}
                        compactOpen={compactMembersOpen}
                        compactClassName={compactMembersClassName}
                        onCollapse={() => void membersSidebarOpen.setValue(false)}
                        sidebarOpen={false}
                    />
                    <div className="flex min-h-0 min-w-0 flex-1">
                    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                    <div className="relative min-h-0 flex-1 flex flex-col">
                        {room.upgrade.successor_room_id && <RoomUpgradeBanner replacementAction={replacementAction} />}
                        {(focus.failed || openError) && <StatusPanel layout="banner" variant="warning" action={<>
                            <Button variant="outline" size="xs" onClick={() => { if (focus.failed) focus.retry(); else void openTimeline(clientId, roomId, { preserveHistory: timelineMode.kind === "event" && hitEnd }); }}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>
                            <Button variant="outline" size="xs" onClick={handleJumpToPresent}>{t("inbox.openLatest", { defaultValue: "Open latest messages" })}</Button>
                        </>}>{t("inbox.restoreFailed", { defaultValue: "Your reading position could not be loaded. Check your connection and try again." })}</StatusPanel>}
                        {focus.unavailable && <StatusPanel layout="banner" variant="warning" action={<Button variant="outline" size="xs" onClick={handleJumpToPresent}>{t("inbox.openLatest", { defaultValue: "Open latest messages" })}</Button>}>
                            {t("inbox.missingEvent", { defaultValue: "That message is unavailable. Your reading position could not be restored." })}
                        </StatusPanel>}
                        <TimelinePanel
                            positionBlocked={(Boolean(activeFocusRequest) && !warmRestoreLatestAtBottom) || focus.unavailable || focus.failed || openError}
                            suppressLoadingIndicator={focus.unavailable || focus.failed || openError}
                            captureBlocked={isRefreshing || !timelineReady || Boolean(activeFocusRequest)}
                            onRenderReady={handleRenderReady}
                            onPositionReady={setPositionReady}
                            ref={timelinePanelRef}
                            roomId={roomId}
                            clientId={clientId}
                            emoticonMap={renderEmoticonMap}
                            tagByUserId={tagByUserId}
                            isDirectRoom={room.is_direct}
                            showReadReceipts={effectiveShowReadReceipts}
                            emojiEntries={effectiveEmoticons.emojiEntries}
                            items={threadProjection.items}
                            threadCards={threadProjection.cards}
                            unreadMarkerNotice={unreadMarkerNotice}
                            unreadThreadsNotice={unreadThreadsNotice}
                            onOpenThread={generation !== undefined && !isRefreshing ? thread.open : undefined}
                            suspendRoomScroll={thread.ownsReading}
                            readMarker={readMarker}
                            events={renderEvents}
                            viewKey={timelineViewKey}
                            presentationGeneration={presentationGeneration}
                            presentationPending={presentationPending}
                            backPaginating={backPaginating}
                            forwardPaginating={forwardPaginating}
                            hitStart={hitStart}
                            hitEnd={hitEnd}
                            isLiveTimeline={timelineMode.kind === "live"}
                            isViewingHistory={isViewingHistory}
                            ignoredUserIds={ignoredUserIds}
                            focusedEventId={focusedEventId}
                            paginateBackward={paginateBackward}
                            paginateForward={paginateForward}
                            unpaginateAroundScrollToken={unpaginateAroundScrollToken}
                            fetchReplyDetails={fetchReplyDetails}
                            eventById={eventById}
                            editingEventId={messageEditing.editingEventId}
                            editMembers={messageEditing.editMembers}
                            editMembersLoading={messageEditing.editMembersLoading}
                            loadEditMembers={messageEditing.loadEditMembers}
                            editMentionLabelMap={messageEditing.editMentionLabelMap}
                            autoplayGifs={autoplayGifs.value}
                            collapseImagesByDefault={collapseImagesByDefault.value}
                            previewMedia={previewMedia}
                            previewUrls={urlPreviewsEnabled.value}
                            autoLoadRemoteGifLinks={autoLoadRemoteGifLinks.value}
                            predecessor={timelinePredecessor}
                            showStateEvents={developerMode.value}
                            isWindowFocused={isWindowFocused}
                            autoReadEnabled={
                                receiptsEnabled
                                && timelineMode.kind === "live"
                                && !isViewingHistory
                                && hitEnd
                                && generation !== undefined
                            }
                            onReadInteraction={receiptsEnabled && !isViewingHistory ? markReadProgress : undefined}
                            onVisibleFullyReadChange={onVisibleFullyReadChange}
                            onReply={handleReply}
                            onBeginEdit={messageEditing.handleBeginEditPreviousMessage}
                            onCancelEdit={messageEditing.handleCancelMessageEdit}
                            onSaveEdit={messageEditing.handleSaveMessageEdit}
                            onToggleReaction={roomMessageActions.handleToggleReaction}
                            onRedact={roomMessageActions.handleRedact}
                            permissions={roomMessageActions.permissions}
                            canRedactOthers={roomMessageActions.canRedactOthers}
                            onJumpToPresent={handleJumpToPresent}
                            onRequestEventFocus={handleRequestEventFocus}
                        />
                        <MessageSearchSheet
                            room={room}
                            query={messageSearch.query}
                            mode={messageSearch.mode}
                            open={messageSearch.open}
                            roomEmoticonMap={renderEmoticonMap}
                            onModeChange={messageSearch.setMode}
                            onResultClick={messageSearch.handleResultClick}
                        />
                        {typingIndicator.visible && (
                            <TypingIndicatorOverlay
                                active={typingIndicator.active}
                                clientId={clientId}
                                knownUsers={knownUsers}
                                userIds={typingIndicator.users}
                            />
                        )}
                    </div>
                    <Composer
                        ref={composerRef}
                        access={composerAccess} permissions={roomMessageActions.permissions} replacementAction={replacementAction}
                        suspendAutoFocus={thread.ownsReading || Boolean(thread.active) || listOpen || pinsVisible}
                        roomId={roomId}
                        clientId={clientId}
                        effectiveEmojiEntries={effectiveEmoticons.emojiEntries}
                        emoticonMap={effectiveEmoticons.map}
                        customGifResults={effectiveEmoticons.customMediaResults}
                        replyingTo={replyingTo}
                        editingEventId={messageEditing.editingEventId}
                        lastEditableOwnEvent={messageEditing.lastEditableOwnEvent}
                        onBeginEditPreviousMessage={messageEditing.handleBeginEditPreviousMessage}
                        onFocusActiveEdit={messageEditing.handleFocusActiveMessageEdit}
                        onClearReply={handleClearReply}
                        onMessageSent={handleMessageSent}
                        onScrollToBottom={handleJumpToPresent}
                    />
                    {fileDragActive && (
                        <TimelineFileDropOverlay />
                    )}
                    </div>
                    <ChatMembersPanels
                        clientId={clientId}
                        roomId={roomId}
                        compactOpen={false}
                        compactClassName=""
                        onCollapse={() => void membersSidebarOpen.setValue(false)}
                        onExpand={() => void membersSidebarOpen.setValue(true)}
                        sidebarAvailable={sidebarMembersAvailable}
                        sidebarOpen={sidebarMembersOpen}
                    />
                    </div>
                </div>

                {(pinsOpen || listOpen || thread.active) && (
                    <RoomSidePanel
                        visible={Boolean(thread.active || listOpen || pinsVisible)}
                        overlayOnly={isVoicePanel}
                        onCollapse={closeSidePanel}
                    >
                        {pinsOpen && <RoomPinsPanel key={scopeKey} clientId={clientId} roomId={roomId}
                            listRef={pinsList} restoreScroll={visit?.panelScroll}
                            onSelect={pinEventId => useNavigationStore.getState().updateVisit(clientId, roomId, { pinEventId })}
                            hidden={!pinsVisible} onOpen={(id, trigger) => openFocusedEvent(clientId, roomId, id, trigger)} onClose={closeList} />}
                        {listOpen && <RoomThreadsPanel key={scopeKey} clientId={clientId} roomId={roomId} ignoredUserIds={ignoredUserIds}
                            ownUserId={ownUserId} threads={roomThreads}
                            hidden={Boolean(thread.active)} roomEvents={eventById} onOpen={thread.open} onClose={closeList} />}
                        {thread.active && <ThreadPane key={JSON.stringify(thread.active.target)} reader={thread.active} composing={thread.composing}
                            readEnabled={thread.ownsReading && timelineReady && readPreferencesReady && !isRefreshing && !openError && !presentationPending}
                            publicReadReceipt={effectivePublicReadReceipt} takeOpenRead={thread.takeOpenRead}
                            permissions={roomMessageActions.permissions} composerAccess={composerAccess} replacementAction={replacementAction} ownUserId={ownUserId}
                            composerEmoticons={effectiveEmoticons.map} customGifResults={effectiveEmoticons.customMediaResults}
                            root={eventById.get(thread.active.target.scope.root_event_id)}
                            entry={thread.entryId ? eventById.get(thread.entryId) : undefined}
                            onClose={thread.close} onFocus={() => thread.setOwnsReading(true)}
                            emoticonMap={renderEmoticonMap} tagByUserId={tagByUserId} isDirectRoom={room.is_direct} showReadReceipts={effectiveShowReadReceipts} emojiEntries={effectiveEmoticons.emojiEntries} ignoredUserIds={ignoredUserIds}
                            autoplayGifs={autoplayGifs.value} collapseImagesByDefault={collapseImagesByDefault.value}
                            previewMedia={previewMedia} previewUrls={urlPreviewsEnabled.value}
                            autoLoadRemoteGifLinks={autoLoadRemoteGifLinks.value} showStateEvents={developerMode.value} />}
                    </RoomSidePanel>
                )}
                </div>
            </SendFailureRemediationCoordinator>
        </UserInfoPopoverProvider>
        </UserMenuRoomContext.Provider>
        </RoomPinsProvider>
    );
}
