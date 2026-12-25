import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { VList } from "virtua";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { getEventReadReceipts } from "@/core/bridge/rooms";
import type { TimelineReadReceiptEntry } from "@/core/types";
import { useUserInfoPopover } from "@/features/user-info-popover";
import { useClientStore } from "@/stores/client-store";
import { useIgnoredUserIds } from "@/stores/ignored-users-store";
import { formatTimelineTimestamp } from "../../model/timeline-format";
import {
  useReadReceiptPopoverStore,
  type ReadReceiptPopoverTarget,
} from "../../state/read-receipt-popover-store";
import {
  makeTimelineView,
  timelineViewKey,
  useTimelineReadReceiptsStore,
} from "../../state/timeline-read-receipts-store";
import { colorForSender } from "./event-tile-model";
import {
  formatRelativeReadTime,
  isEligibleReader,
  mergeUniqueReaders,
  readerDisplayName,
} from "./read-receipt-model";

const READ_RECEIPTS_PAGE_SIZE = 50;
const VIRTUALIZE_THRESHOLD = 20;
const POPOVER_ROW_HEIGHT_PX = 44;
const POPOVER_MAX_LIST_HEIGHT_PX = 256;

interface PopoverPageState {
  readers: TimelineReadReceiptEntry[];
  totalCount: number;
  hasMore: boolean;
  nextOffset: number;
  loading: boolean;
  error: boolean;
}

const INITIAL_PAGE_STATE: PopoverPageState = {
  readers: [],
  totalCount: 0,
  hasMore: false,
  nextOffset: 0,
  loading: false,
  error: false,
};

export interface ReadReceiptPopoverHostProps {
  clientId?: string;
  roomId?: string;
  threadRootId?: string;
  showReadReceipts?: boolean;
}

function isReceiptTriggerTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-read-receipt-trigger]") !== null;
}

function ReadReceiptReaderRow({
  clientId,
  formatter,
  now,
  onSelectReader,
  reader,
}: {
  clientId: string;
  formatter: Intl.RelativeTimeFormat;
  now: number;
  onSelectReader: (reader: TimelineReadReceiptEntry, rect: DOMRect) => void;
  reader: TimelineReadReceiptEntry;
}) {
  const displayName = readerDisplayName(reader);
  const exactTimestamp = reader.timestampMs != null ? formatTimelineTimestamp(reader.timestampMs) : "";
  const relativeTime = formatRelativeReadTime(reader.timestampMs, formatter, now);
  const isoTimestamp = reader.timestampMs != null && exactTimestamp
    ? new Date(reader.timestampMs).toISOString()
    : undefined;

  return (
    <Button
      type="button"
      variant="ghost"
      size="inline"
      data-read-receipt-row={reader.userId}
      className="flex h-11 w-full min-w-0 items-center gap-2.5 rounded-none px-3 py-1.5 text-left font-normal"
      onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
        onSelectReader(reader, event.currentTarget.getBoundingClientRect());
      }}
    >
      <Avatar
        size="sm"
        animated={false}
        clientId={clientId}
        userId={reader.userId}
        src={reader.avatarUrl}
        alt=""
        fallback={displayName}
        fallbackColor={colorForSender(reader.userId)}
        className="shrink-0"
      />
      <span className="min-w-0 flex-1">
        <bdi className="block truncate text-sm font-medium leading-4 text-foreground">
          {displayName}
        </bdi>
        <span className="block truncate text-xs leading-4 text-muted-foreground">
          {reader.userId}
        </span>
      </span>
      {relativeTime && (
        <time
          className="shrink-0 text-xs tabular-nums text-muted-foreground"
          dateTime={isoTimestamp}
          title={exactTimestamp || undefined}
        >
          {relativeTime}
        </time>
      )}
    </Button>
  );
}

function ReadReceiptPopoverDialog({
  onClose,
  target,
}: {
  onClose: () => void;
  target: ReadReceiptPopoverTarget;
}) {
  const { t, i18n } = useTranslation();
  const { open: openUserInfoPopover } = useUserInfoPopover();
  const selfUserId = useClientStore((state) => (
    state.activeClientId === target.clientId ? (state.myProfile?.user_id ?? null) : null
  ));
  const ignoredUserIds = useIgnoredUserIds(target.clientId);

  const summary = useTimelineReadReceiptsStore(
    (state) => state.byView[target.viewKey]?.byEvent[target.remoteEventId],
  );
  const viewGeneration = useTimelineReadReceiptsStore(
    (state) => state.byView[target.viewKey]?.generation,
  );

  const [pageState, setPageState] = useState<PopoverPageState>(INITIAL_PAGE_STATE);
  const [hasLoadedRemote, setHasLoadedRemote] = useState(false);
  const fetchRequestIdRef = useRef(0);
  const suppressCloseFocusRef = useRef(false);
  const targetRef = useRef(target);
  targetRef.current = target;

  const virtualAnchorRef = useMemo(
    () => ({ current: target.triggerEl }),
    [target.triggerEl],
  );

  const locale = i18n.resolvedLanguage ?? i18n.language;
  const relativeFormatter = useMemo(
    () => new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" }),
    [locale],
  );

  const filteredInlineReaders = useMemo(() => {
    if (!summary) return [];
    return summary.readers.filter((entry) =>
      isEligibleReader(entry, selfUserId, target.senderId, ignoredUserIds),
    );
  }, [ignoredUserIds, selfUserId, summary, target.senderId]);

  const adjustedInlineTotalCount = useMemo(() => {
    if (!summary) return 0;
    const removedInlineCount = summary.readers.length - filteredInlineReaders.length;
    return Math.max(filteredInlineReaders.length, summary.totalCount - removedInlineCount);
  }, [filteredInlineReaders.length, summary]);

  const needsRemotePagination = Boolean(
    summary && summary.totalCount > summary.readers.length && viewGeneration !== undefined,
  );

  const loadPage = useCallback(async (offset: number, replace: boolean) => {
    if (viewGeneration === undefined) return;
    const requestId = ++fetchRequestIdRef.current;
    setPageState((previous) => ({
      ...previous,
      loading: true,
      error: false,
    }));

    try {
      const page = await getEventReadReceipts(
        target.view,
        viewGeneration,
        target.remoteEventId,
        offset,
        READ_RECEIPTS_PAGE_SIZE,
      );
      if (fetchRequestIdRef.current !== requestId) return;
      setHasLoadedRemote(true);
      setPageState((previous) => {
        const nextReaders = replace
          ? page.readers
          : mergeUniqueReaders(previous.readers, page.readers);
        return {
          readers: nextReaders,
          totalCount: page.totalCount,
          hasMore: page.hasMore,
          nextOffset: offset + page.readers.length,
          loading: false,
          error: false,
        };
      });
    } catch {
      if (fetchRequestIdRef.current !== requestId) return;
      setPageState((previous) => ({
        ...previous,
        loading: false,
        error: true,
      }));
    }
  }, [target.remoteEventId, target.view, viewGeneration]);

  useEffect(() => {
    suppressCloseFocusRef.current = false;
    fetchRequestIdRef.current += 1;
    setHasLoadedRemote(false);
    setPageState(INITIAL_PAGE_STATE);
    if (!needsRemotePagination) return;
    void loadPage(0, true);
  }, [loadPage, needsRemotePagination, target.remoteEventId, target.viewKey, viewGeneration]);

  useEffect(() => {
    const handleScroll = (event: Event) => {
      const trigger = targetRef.current.triggerEl;
      if (!trigger) return;
      const eventTarget = event.target;
      const scrolledAncestor =
        eventTarget === document
        || eventTarget === document.documentElement
        || (eventTarget instanceof Node && eventTarget.contains(trigger));
      if (!scrolledAncestor) return;
      suppressCloseFocusRef.current = true;
      fetchRequestIdRef.current += 1;
      onClose();
    };

    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener("scroll", handleScroll, { capture: true });
    };
  }, [onClose]);

  const isEmptyOrDisconnected =
    !target.triggerEl.isConnected
    || !summary
    || filteredInlineReaders.length === 0
    || adjustedInlineTotalCount === 0;

  useEffect(() => {
    if (!isEmptyOrDisconnected) return;
    suppressCloseFocusRef.current = true;
    onClose();
  }, [isEmptyOrDisconnected, onClose]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen) {
      fetchRequestIdRef.current += 1;
      onClose();
    }
  }, [onClose]);

  const handleOutsideInteraction = useCallback((event: { target: EventTarget | null; preventDefault: () => void }) => {
    if (isReceiptTriggerTarget(event.target)) {
      event.preventDefault();
      return;
    }
    suppressCloseFocusRef.current = true;
  }, []);

  const handleEscapeKeyDown = useCallback((event: KeyboardEvent) => {
    suppressCloseFocusRef.current = false;
    event.stopPropagation();
    const trigger = targetRef.current.triggerEl;
    if (trigger && trigger.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  }, []);

  const handleContentKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
    }
  }, []);

  const handleCloseAutoFocus = useCallback((event: Event) => {
    if (suppressCloseFocusRef.current) {
      suppressCloseFocusRef.current = false;
      event.preventDefault();
      return;
    }
    const trigger = targetRef.current.triggerEl;
    if (!trigger || !trigger.isConnected) return;
    event.preventDefault();
    trigger.focus({ preventScroll: true });
  }, []);

  const handleSelectReader = useCallback((reader: TimelineReadReceiptEntry, rect: DOMRect) => {
    suppressCloseFocusRef.current = true;
    fetchRequestIdRef.current += 1;
    onClose();
    openUserInfoPopover(reader.userId, target.clientId, rect);
  }, [onClose, openUserInfoPopover, target.clientId]);

  const filteredRemoteReaders = useMemo(
    () => pageState.readers.filter((entry) =>
      isEligibleReader(entry, selfUserId, target.senderId, ignoredUserIds),
    ),
    [ignoredUserIds, pageState.readers, selfUserId, target.senderId],
  );

  const popoverReaders = hasLoadedRemote ? filteredRemoteReaders : filteredInlineReaders;
  const popoverTotalCount = useMemo(() => {
    if (!hasLoadedRemote) return adjustedInlineTotalCount;
    const removedRemoteCount = pageState.readers.length - filteredRemoteReaders.length;
    return Math.max(filteredRemoteReaders.length, pageState.totalCount - removedRemoteCount);
  }, [
    adjustedInlineTotalCount,
    filteredRemoteReaders.length,
    hasLoadedRemote,
    pageState.readers.length,
    pageState.totalCount,
  ]);

  if (isEmptyOrDisconnected) return null;

  const now = Date.now();
  const useVirtualizedList = popoverReaders.length > VIRTUALIZE_THRESHOLD;
  const virtualListHeight = Math.min(
    POPOVER_MAX_LIST_HEIGHT_PX,
    popoverReaders.length * POPOVER_ROW_HEIGHT_PX,
  );

  return (
    <Popover open onOpenChange={handleOpenChange}>
      <PopoverAnchor virtualRef={virtualAnchorRef} />
      <PopoverContent
        side="top"
        align="end"
        collisionPadding={12}
        className="w-72 p-0"
        data-read-receipt-popover=""
        data-read-receipt-event-id={target.remoteEventId}
        onInteractOutside={handleOutsideInteraction}
        onPointerDownOutside={handleOutsideInteraction}
        onEscapeKeyDown={handleEscapeKeyDown}
        onKeyDown={handleContentKeyDown}
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <span className="text-xs font-semibold tabular-nums text-foreground">
            {t("timeline.readReceipts.seenByCount", {
              count: popoverTotalCount,
              defaultValue: "Seen by {{count}}",
            })}
          </span>
          {pageState.loading && (
            <Loader2
              className="size-3.5 animate-spin text-muted-foreground"
              aria-label={t("timeline.readReceipts.loading", { defaultValue: "Loading readers" })}
            />
          )}
        </div>

        {useVirtualizedList ? (
          <div className="overflow-hidden py-1" data-read-receipt-virtualized="">
            <VList
              data={popoverReaders}
              itemSize={POPOVER_ROW_HEIGHT_PX}
              style={{ height: virtualListHeight }}
              className="scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
            >
              {(reader) => (
                <ReadReceiptReaderRow
                  key={reader.userId}
                  clientId={target.clientId}
                  formatter={relativeFormatter}
                  now={now}
                  onSelectReader={handleSelectReader}
                  reader={reader}
                />
              )}
            </VList>
          </div>
        ) : (
          <div className="max-h-64 overflow-y-auto py-1">
            {popoverReaders.map((reader) => (
              <ReadReceiptReaderRow
                key={reader.userId}
                clientId={target.clientId}
                formatter={relativeFormatter}
                now={now}
                onSelectReader={handleSelectReader}
                reader={reader}
              />
            ))}
          </div>
        )}

        {pageState.error && (
          <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground">
            <span>
              {t("timeline.readReceipts.loadFailed", {
                defaultValue: "Could not load all readers.",
              })}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                void loadPage(pageState.nextOffset, !hasLoadedRemote);
              }}
            >
              {t("common.actions.retry", { defaultValue: "Retry" })}
            </Button>
          </div>
        )}

        {!pageState.error && pageState.hasMore && (
          <div className="border-t border-border px-2 py-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="w-full"
              disabled={pageState.loading}
              onClick={() => {
                void loadPage(pageState.nextOffset, false);
              }}
            >
              {pageState.loading
                ? t("timeline.readReceipts.loadingMore", { defaultValue: "Loading…" })
                : t("timeline.readReceipts.loadMore", { defaultValue: "Load more" })}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export function ReadReceiptPopoverHost({
  clientId,
  roomId,
  threadRootId,
  showReadReceipts = true,
}: ReadReceiptPopoverHostProps) {
  const hostViewKey = useMemo(() => {
    if (!clientId || !roomId) return null;
    return timelineViewKey(makeTimelineView(clientId, roomId, threadRootId));
  }, [clientId, roomId, threadRootId]);

  const activeTarget = useReadReceiptPopoverStore((state) => {
    if (!state.target) return null;
    if (hostViewKey && state.target.viewKey !== hostViewKey) return null;
    return state.target;
  });
  const close = useReadReceiptPopoverStore((state) => state.close);
  const closeForView = useReadReceiptPopoverStore((state) => state.closeForView);

  useEffect(() => {
    if (!showReadReceipts && activeTarget) {
      close();
    }
  }, [activeTarget, close, showReadReceipts]);

  useEffect(() => () => {
    if (hostViewKey) {
      closeForView(hostViewKey);
    } else {
      close();
    }
  }, [close, closeForView, hostViewKey]);

  if (!showReadReceipts || !activeTarget) return null;

  return <ReadReceiptPopoverDialog target={activeTarget} onClose={close} />;
}
