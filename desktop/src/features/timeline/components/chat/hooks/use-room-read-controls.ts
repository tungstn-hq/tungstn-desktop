import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import {
  markRoomAsRead,
  onRoomMarkedAsRead,
  sendFullyReadMarker,
  sendTimelineReadReceipt,
  setRoomMarkedUnread,
} from "@/core/bridge/rooms";
import { resolveAccountReadReceiptType } from "@/core/preferences/read-receipt-preference";
import { hasOpenShortcutModal } from "@/core/shortcuts/shortcut-manager";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { timelineHasEventId, type TimelineReadMarker } from "../../messages/timeline-read-marker";
import type {
  TimelinePanelHandle,
  TimelineUnreadMarkerNotice,
} from "../../messages/timeline-panel";
import type {
  FullyReadMarkerTracker,
  ReadProgressTargets,
} from "./use-timeline-read-receipts";

const MAIN_TIMELINE_SCOPE = { kind: "room" } as const;

const ESCAPE_BLOCKING_OVERLAY_SELECTOR = [
  "[data-emoji-picker-root]",
  "[role='menu']",
  "[role='listbox']",
  "[data-slot='popover-content'][data-state='open']",
  "[data-slot='dropdown-menu-content'][data-state='open']",
  "[data-slot='context-menu-content'][data-state='open']",
  "[data-slot='select-content'][data-state='open']",
  "[data-shortcut-overview][data-state='open']",
].join(", ");

interface OffWindowUnreadState {
  scopeKey: string;
  pinnedMarkerId: string | null;
  dismissedMarkerId: string | null;
}

function createOffWindowState(scopeKey: string): OffWindowUnreadState {
  return { scopeKey, pinnedMarkerId: null, dismissedMarkerId: null };
}

function latestMainRemoteEventId(
  events: readonly TimelineEventData[],
  options: {
    excludeRedacted?: boolean;
    excludeEncrypted?: boolean;
    excludeOwnUserId?: string | null;
  } = {},
): string | null {
  const excludeEncrypted = options.excludeEncrypted ?? true;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event?.is_remote || !event.remote_event_id || event.thread_root_event_id) continue;
    if (excludeEncrypted && event.content.type === "Encrypted") continue;
    if (options.excludeRedacted && event.is_redacted) continue;
    if (options.excludeOwnUserId && event.sender_id === options.excludeOwnUserId) continue;
    return event.remote_event_id;
  }
  return null;
}

export interface UseRoomReadControlsArgs {
  clientId: string;
  roomId: string;
  generation?: number;
  ownUserId: string | null;
  isJoinedRoom: boolean;
  items: TimelineItemData[];
  events: TimelineEventData[];
  ready: boolean;
  isViewingHistory: boolean;
  readMarker: TimelineReadMarker | null;
  fullyReadEventId: string | null;
  hasRoomUnreadActivity: boolean;
  isRoomMarkedUnread: boolean;
  unreadThreadCount: number;
  /** Whether thread unread state has resolved at least once (`roomThreads.state.source !== undefined`). */
  threadsResolved?: boolean;
  readPreferencesReady: boolean;
  publicReadReceipt: boolean;
  readReceiptsLoading: boolean;
  readReceiptsLoadFailed: boolean;
  escapeBlocked: boolean;
  mainContainerRef: RefObject<HTMLDivElement | null>;
  timelinePanelRef: RefObject<TimelinePanelHandle | null>;
  fullyReadTracker: FullyReadMarkerTracker;
  flushPendingReadMarker: (overrideTargetEventId?: string | null) => void;
  markReadProgress: (targets: ReadProgressTargets | null) => void;
  dismissReadMarker: () => void;
  onJumpToEvent: (eventId: string) => void;
}

export function useRoomReadControls({
  clientId,
  roomId,
  generation,
  ownUserId,
  isJoinedRoom,
  items,
  events,
  ready,
  isViewingHistory,
  readMarker,
  fullyReadEventId,
  hasRoomUnreadActivity,
  isRoomMarkedUnread,
  unreadThreadCount,
  threadsResolved = true,
  readPreferencesReady,
  publicReadReceipt,
  readReceiptsLoading,
  readReceiptsLoadFailed,
  escapeBlocked,
  mainContainerRef,
  timelinePanelRef,
  fullyReadTracker,
  flushPendingReadMarker,
  markReadProgress,
  dismissReadMarker,
  onJumpToEvent,
}: UseRoomReadControlsArgs) {
  const scopeKey = JSON.stringify([clientId, roomId]);
  const [storedOffWindow, setOffWindow] = useState(() => createOffWindowState(scopeKey));
  let offWindow = storedOffWindow.scopeKey === scopeKey
    ? storedOffWindow
    : createOffWindowState(scopeKey);

  const fullyReadLoaded = Boolean(fullyReadEventId && timelineHasEventId(items, fullyReadEventId));
  if (ready) {
    let next = offWindow;
    if (next.pinnedMarkerId && next.pinnedMarkerId !== fullyReadEventId) {
      next = { ...next, pinnedMarkerId: null };
    }
    if (next.dismissedMarkerId && next.dismissedMarkerId !== fullyReadEventId) {
      next = { ...next, dismissedMarkerId: null };
    }
    if (readMarker !== null || fullyReadLoaded) {
      if (next.pinnedMarkerId !== null) {
        next = { ...next, pinnedMarkerId: null };
      }
    } else if (
      !isViewingHistory
      && fullyReadEventId
      && hasRoomUnreadActivity
      && next.dismissedMarkerId !== fullyReadEventId
      && next.pinnedMarkerId !== fullyReadEventId
    ) {
      next = { ...next, pinnedMarkerId: fullyReadEventId };
    }
    offWindow = next;
  }
  if (offWindow !== storedOffWindow) setOffWindow(offWindow);

  const dismissOffWindowUnread = useCallback(() => {
    setOffWindow((current) => {
      const base = current.scopeKey === scopeKey ? current : createOffWindowState(scopeKey);
      return {
        ...base,
        pinnedMarkerId: null,
        dismissedMarkerId: fullyReadEventId,
      };
    });
  }, [fullyReadEventId, scopeKey]);

  const recordLatestMainSent = useCallback(() => {
    const latestMain = latestMainRemoteEventId(events, { excludeEncrypted: false });
    if (latestMain) {
      fullyReadTracker.markSent(latestMain);
    }
  }, [events, fullyReadTracker]);

  // Dismiss local dividers immediately when any surface (sidebar context menu,
  // command palette, banner button, or Escape) marks this room as read.
  useEffect(() => {
    if (!clientId || !roomId) return;
    return onRoomMarkedAsRead((markedClientId, markedRoomId) => {
      if (markedClientId !== clientId || markedRoomId !== roomId) return;
      recordLatestMainSent();
      fullyReadTracker.clearPending();
      dismissReadMarker();
      dismissOffWindowUnread();
    });
  }, [clientId, dismissOffWindowUnread, dismissReadMarker, fullyReadTracker, recordLatestMainSent, roomId]);

  const resolveExplicitReceiptType = useCallback(() => {
    const preferredReceiptType = publicReadReceipt ? ("m.read" as const) : ("m.read.private" as const);
    return !readReceiptsLoading && !readReceiptsLoadFailed
      ? Promise.resolve(preferredReceiptType)
      : resolveAccountReadReceiptType(clientId);
  }, [clientId, publicReadReceipt, readReceiptsLoadFailed, readReceiptsLoading]);

  const handleExplicitMarkRoomAsRead = useCallback(() => {
    if (!clientId || !roomId || !isJoinedRoom) return;
    recordLatestMainSent();
    fullyReadTracker.clearPending();
    dismissReadMarker();
    dismissOffWindowUnread();
    void resolveExplicitReceiptType()
      .then((receiptType) => markRoomAsRead(clientId, roomId, receiptType))
      .catch(() => undefined);
  }, [
    clientId,
    dismissOffWindowUnread,
    dismissReadMarker,
    fullyReadTracker,
    isJoinedRoom,
    recordLatestMainSent,
    resolveExplicitReceiptType,
    roomId,
  ]);

  // Main-timeline-only manual clear used when unread threads exist so pressing
  // Escape or dismissing the main unread banner never wipes unread threads.
  const handleMarkMainTimelineAsRead = useCallback(() => {
    if (!clientId || !roomId || !isJoinedRoom) return;
    fullyReadTracker.clearPending();
    dismissReadMarker();
    dismissOffWindowUnread();

    const targetFullyRead = latestMainRemoteEventId(events, { excludeEncrypted: false });
    if (targetFullyRead) {
      fullyReadTracker.markSent(targetFullyRead);
      void sendFullyReadMarker(clientId, roomId, targetFullyRead).catch(() => {
        fullyReadTracker.clearFailed(targetFullyRead);
      });
    }

    const targetReceipt = latestMainRemoteEventId(events, {
      excludeRedacted: true,
      excludeOwnUserId: ownUserId,
    });
    if (targetReceipt && generation !== undefined) {
      void resolveExplicitReceiptType()
        .then((receiptType) => sendTimelineReadReceipt(
          { clientId, roomId, scope: MAIN_TIMELINE_SCOPE },
          generation,
          targetReceipt,
          receiptType,
        ))
        .catch(() => undefined);
    }

    if (isRoomMarkedUnread) {
      void setRoomMarkedUnread(clientId, roomId, false).catch(() => undefined);
    }
  }, [
    clientId,
    dismissOffWindowUnread,
    dismissReadMarker,
    events,
    fullyReadTracker,
    generation,
    isJoinedRoom,
    isRoomMarkedUnread,
    ownUserId,
    resolveExplicitReceiptType,
    roomId,
  ]);

  const handleMarkCurrentTimelineAsRead = useCallback(() => {
    if (!threadsResolved || unreadThreadCount > 0) {
      handleMarkMainTimelineAsRead();
    } else {
      handleExplicitMarkRoomAsRead();
    }
  }, [handleExplicitMarkRoomAsRead, handleMarkMainTimelineAsRead, threadsResolved, unreadThreadCount]);

  const handleMessageSent = useCallback(() => {
    if (readPreferencesReady) {
      const visible = timelinePanelRef.current?.getVisibleReadTargets?.() ?? null;
      const targetFullyRead = visible?.fullyReadEventId ?? latestMainRemoteEventId(events);
      const targetReadReceipt =
        visible?.readReceiptEventId
        ?? latestMainRemoteEventId(events, {
          excludeRedacted: true,
          excludeOwnUserId: ownUserId,
        });
      flushPendingReadMarker(targetFullyRead);
      if (targetReadReceipt) {
        markReadProgress({
          fullyReadEventId: null,
          readReceiptEventId: targetReadReceipt,
        });
      }
    }
    dismissReadMarker();
    dismissOffWindowUnread();
  }, [
    dismissOffWindowUnread,
    dismissReadMarker,
    events,
    flushPendingReadMarker,
    markReadProgress,
    ownUserId,
    readPreferencesReady,
    timelinePanelRef,
  ]);

  const hasOffWindowUnread = Boolean(
    fullyReadEventId
    && offWindow.pinnedMarkerId === fullyReadEventId
    && offWindow.dismissedMarkerId !== fullyReadEventId
    && !fullyReadLoaded,
  );
  const hasAnythingToClear = hasRoomUnreadActivity || readMarker !== null || hasOffWindowUnread;

  useEffect(() => {
    if (!isJoinedRoom || !clientId || !roomId || escapeBlocked) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!hasAnythingToClear) return;
      if (document.body.dataset.shortcutRecording === "true") return;
      if (mainContainerRef.current?.closest("[inert], [aria-hidden='true']")) return;
      if (hasOpenShortcutModal()) return;
      if (document.querySelector(ESCAPE_BLOCKING_OVERLAY_SELECTOR) !== null) return;
      if (
        event.target instanceof HTMLElement
        && event.target.matches("input, textarea, select")
        && !event.target.closest("[data-command-target='composer-input']")
      ) {
        return;
      }
      event.preventDefault();
      handleMarkCurrentTimelineAsRead();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    clientId,
    escapeBlocked,
    handleMarkCurrentTimelineAsRead,
    hasAnythingToClear,
    isJoinedRoom,
    mainContainerRef,
    roomId,
  ]);

  const unreadMarkerNotice = useMemo<TimelineUnreadMarkerNotice | undefined>(() => {
    if (!isJoinedRoom || !clientId || !roomId) return undefined;
    return {
      fullyReadEventId,
      hasOffWindowUnread,
      onJumpToEvent,
      onMarkAsRead: handleMarkCurrentTimelineAsRead,
    };
  }, [
    clientId,
    fullyReadEventId,
    handleMarkCurrentTimelineAsRead,
    hasOffWindowUnread,
    isJoinedRoom,
    onJumpToEvent,
    roomId,
  ]);

  return {
    handleExplicitMarkRoomAsRead,
    handleMessageSent,
    unreadMarkerNotice,
  };
}
