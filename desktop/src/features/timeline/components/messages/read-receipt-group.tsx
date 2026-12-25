import {
  memo,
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { getEventReadReceipts } from "@/core/bridge/rooms";
import type { TimelineReadReceiptEntry } from "@/core/types";
import { useUserInfoPopover } from "@/features/user-info-popover";
import { cn } from "@/lib/utils";
import { useClientStore } from "@/stores/client-store";
import { useIgnoredUserIds } from "@/stores/ignored-users-store";
import { formatTimelineTimestamp } from "../../model/timeline-format";
import {
  makeTimelineView,
  timelineViewKey,
  useTimelineReadReceiptsStore,
} from "../../state/timeline-read-receipts-store";
import { colorForSender } from "./event-tile-model";

const MAIN_TIMELINE_MAX_AVATARS = 4;
const THREAD_PANE_MAX_AVATARS = 2;
const READ_RECEIPTS_PAGE_SIZE = 50;
const VIRTUALIZE_THRESHOLD = 20;
const POPOVER_ROW_HEIGHT_PX = 44;
const POPOVER_MAX_LIST_HEIGHT_PX = 256;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const RELATIVE_UNITS = [
  [365 * DAY_MS, "year"],
  [30 * DAY_MS, "month"],
  [DAY_MS, "day"],
  [HOUR_MS, "hour"],
  [MINUTE_MS, "minute"],
] as const;

export interface ReadReceiptGroupProps {
  clientId: string;
  roomId: string;
  threadRootId?: string;
  remoteEventId: string | null;
  senderId: string;
  isDirectRoom?: boolean;
  showReadReceipts?: boolean;
  suppressed?: boolean;
}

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

function readerDisplayName(entry: TimelineReadReceiptEntry): string {
  return entry.displayName?.trim() || entry.userId;
}

function isolateBidi(text: string): string {
  return `\u2068${text}\u2069`;
}

function isEligibleReader(
  entry: TimelineReadReceiptEntry,
  selfUserId: string | null,
  senderId: string,
  ignoredUserIds: ReadonlySet<string>,
): boolean {
  if (selfUserId && entry.userId === selfUserId) return false;
  if (entry.userId === senderId) return false;
  if (ignoredUserIds.has(entry.userId)) return false;
  return true;
}

function mergeUniqueReaders(
  existing: readonly TimelineReadReceiptEntry[],
  incoming: readonly TimelineReadReceiptEntry[],
): TimelineReadReceiptEntry[] {
  if (existing.length === 0) return [...incoming];
  const seen = new Set(existing.map((entry) => entry.userId));
  const merged = [...existing];
  for (const entry of incoming) {
    if (seen.has(entry.userId)) continue;
    seen.add(entry.userId);
    merged.push(entry);
  }
  return merged;
}

function formatRelativeReadTime(
  timestampMs: number | null | undefined,
  formatter: Intl.RelativeTimeFormat,
  now: number,
): string | null {
  if (timestampMs == null || !Number.isFinite(timestampMs)) return null;
  if (!formatTimelineTimestamp(timestampMs)) return null;
  const elapsed = Math.max(0, now - timestampMs);
  for (const [step, unit] of RELATIVE_UNITS) {
    if (elapsed >= step) {
      const value = Math.floor(elapsed / step);
      return formatter.format(-value, unit);
    }
  }
  return formatter.format(0, "second");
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

function ReadReceiptGroupComponent({
  clientId,
  roomId,
  threadRootId,
  remoteEventId,
  senderId,
  isDirectRoom = false,
  showReadReceipts = true,
  suppressed = false,
}: ReadReceiptGroupProps) {
  const { t, i18n } = useTranslation();
  const selfUserId = useClientStore((state) => (
    state.activeClientId === clientId ? (state.myProfile?.user_id ?? null) : null
  ));
  const ignoredUserIds = useIgnoredUserIds(clientId);
  const { open: openUserInfoPopover } = useUserInfoPopover();

  const view = useMemo(
    () => makeTimelineView(clientId, roomId, threadRootId),
    [clientId, roomId, threadRootId],
  );
  const viewKey = useMemo(() => timelineViewKey(view), [view]);

  const summary = useTimelineReadReceiptsStore((state) => {
    if (!remoteEventId) return undefined;
    return state.byView[viewKey]?.byEvent[remoteEventId];
  });
  const viewGeneration = useTimelineReadReceiptsStore(
    (state) => state.byView[viewKey]?.generation,
  );

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [pageState, setPageState] = useState<PopoverPageState>(INITIAL_PAGE_STATE);
  const [hasLoadedRemote, setHasLoadedRemote] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fetchRequestIdRef = useRef(0);
  const suppressCloseFocusRef = useRef(false);

  const locale = i18n.resolvedLanguage ?? i18n.language;
  const relativeFormatter = useMemo(
    () => new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" }),
    [locale],
  );

  const filteredInlineReaders = useMemo(() => {
    if (!summary) return [];
    return summary.readers.filter((entry) =>
      isEligibleReader(entry, selfUserId, senderId, ignoredUserIds),
    );
  }, [ignoredUserIds, selfUserId, senderId, summary]);

  const adjustedInlineTotalCount = useMemo(() => {
    if (!summary) return 0;
    const removedInlineCount = summary.readers.length - filteredInlineReaders.length;
    return Math.max(filteredInlineReaders.length, summary.totalCount - removedInlineCount);
  }, [filteredInlineReaders.length, summary]);

  const needsRemotePagination = Boolean(
    summary && summary.totalCount > summary.readers.length && viewGeneration !== undefined,
  );

  const loadPage = useCallback(async (offset: number, replace: boolean) => {
    if (!remoteEventId || viewGeneration === undefined) return;
    const requestId = ++fetchRequestIdRef.current;
    setPageState((previous) => ({
      ...previous,
      loading: true,
      error: false,
    }));

    try {
      const page = await getEventReadReceipts(
        view,
        viewGeneration,
        remoteEventId,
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
  }, [remoteEventId, view, viewGeneration]);

  useEffect(() => {
    fetchRequestIdRef.current += 1;
    setHasLoadedRemote(false);
    setPageState(INITIAL_PAGE_STATE);
    if (!popoverOpen) return;
    if (!needsRemotePagination) return;
    void loadPage(0, true);
  }, [loadPage, needsRemotePagination, popoverOpen, remoteEventId, viewGeneration, viewKey]);

  useEffect(() => {
    if (!popoverOpen) return;
    const handleScroll = (event: Event) => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const target = event.target;
      const scrolledAncestor =
        target === document
        || target === document.documentElement
        || (target instanceof Node && target.contains(trigger));
      if (!scrolledAncestor) return;
      suppressCloseFocusRef.current = true;
      setTooltipOpen(false);
      setPopoverOpen(false);
      fetchRequestIdRef.current += 1;
      setHasLoadedRemote(false);
      setPageState(INITIAL_PAGE_STATE);
    };

    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener("scroll", handleScroll, { capture: true });
    };
  }, [popoverOpen]);

  const handlePopoverOpenChange = useCallback((nextOpen: boolean) => {
    setTooltipOpen(false);
    setPopoverOpen(nextOpen);
    if (nextOpen) {
      suppressCloseFocusRef.current = false;
      return;
    }
    fetchRequestIdRef.current += 1;
    setHasLoadedRemote(false);
    setPageState(INITIAL_PAGE_STATE);
  }, []);

  const handleTooltipOpenChange = useCallback((nextOpen: boolean) => {
    setTooltipOpen(!popoverOpen && nextOpen);
  }, [popoverOpen]);

  const handleInteractOutside = useCallback(() => {
    suppressCloseFocusRef.current = true;
  }, []);

  const handleEscapeKeyDown = useCallback((event: KeyboardEvent) => {
    suppressCloseFocusRef.current = false;
    event.stopPropagation();
    const trigger = triggerRef.current;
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
    const trigger = triggerRef.current;
    if (!trigger || !trigger.isConnected) return;
    event.preventDefault();
    trigger.focus({ preventScroll: true });
  }, []);

  const handleSelectReader = useCallback((reader: TimelineReadReceiptEntry, rect: DOMRect) => {
    suppressCloseFocusRef.current = true;
    setTooltipOpen(false);
    setPopoverOpen(false);
    openUserInfoPopover(reader.userId, clientId, rect);
  }, [clientId, openUserInfoPopover]);

  const filteredRemoteReaders = useMemo(
    () => pageState.readers.filter((entry) =>
      isEligibleReader(entry, selfUserId, senderId, ignoredUserIds),
    ),
    [ignoredUserIds, pageState.readers, selfUserId, senderId],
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

  if (
    !showReadReceipts
    || suppressed
    || !remoteEventId
    || !summary
    || filteredInlineReaders.length === 0
    || adjustedInlineTotalCount === 0
  ) {
    return null;
  }

  const now = Date.now();
  const firstReader = filteredInlineReaders[0]!;
  const secondReader = filteredInlineReaders[1];
  const firstName = readerDisplayName(firstReader);
  const secondName = secondReader ? readerDisplayName(secondReader) : null;
  const isolatedFirstName = isolateBidi(firstName);
  const isolatedSecondName = secondName ? isolateBidi(secondName) : null;

  let ariaLabel: string;
  let tooltipText: string;

  if (adjustedInlineTotalCount === 1) {
    ariaLabel = t("timeline.readReceipts.ariaLabelOne", {
      name: firstName,
      defaultValue: "Read by {{name}}",
    });
    const relativeTime = formatRelativeReadTime(firstReader.timestampMs, relativeFormatter, now);
    tooltipText = relativeTime
      ? t("timeline.readReceipts.tooltipOneWithTime", {
        name: isolatedFirstName,
        time: relativeTime,
        defaultValue: "Seen by {{name}} · {{time}}",
      })
      : t("timeline.readReceipts.tooltipOne", {
        name: isolatedFirstName,
        defaultValue: "Seen by {{name}}",
      });
  } else if (adjustedInlineTotalCount === 2 && secondName && isolatedSecondName) {
    ariaLabel = t("timeline.readReceipts.ariaLabelTwo", {
      first: firstName,
      second: secondName,
      defaultValue: "Read by {{first}} and {{second}}",
    });
    tooltipText = t("timeline.readReceipts.tooltipTwo", {
      first: isolatedFirstName,
      second: isolatedSecondName,
      defaultValue: "Seen by {{first}} and {{second}}",
    });
  } else if (secondName && isolatedSecondName) {
    const othersCount = Math.max(1, adjustedInlineTotalCount - 2);
    ariaLabel = t("timeline.readReceipts.ariaLabelMany", {
      first: firstName,
      second: secondName,
      count: othersCount,
      defaultValue: "Read by {{first}}, {{second}}, and {{count}} other",
      defaultValue_other: "Read by {{first}}, {{second}}, and {{count}} others",
    });
    tooltipText = t("timeline.readReceipts.tooltipMany", {
      first: isolatedFirstName,
      second: isolatedSecondName,
      count: othersCount,
      defaultValue: "Seen by {{first}}, {{second}}, and {{count}} other",
      defaultValue_other: "Seen by {{first}}, {{second}}, and {{count}} others",
    });
  } else {
    const othersCount = Math.max(1, adjustedInlineTotalCount - 1);
    ariaLabel = t("timeline.readReceipts.ariaLabelOneAndOthers", {
      first: firstName,
      count: othersCount,
      defaultValue: "Read by {{first}} and {{count}} other",
      defaultValue_other: "Read by {{first}} and {{count}} others",
    });
    tooltipText = t("timeline.readReceipts.tooltipOneAndOthers", {
      first: isolatedFirstName,
      count: othersCount,
      defaultValue: "Seen by {{first}} and {{count}} other",
      defaultValue_other: "Seen by {{first}} and {{count}} others",
    });
  }

  const isDirectSingleReader = Boolean(isDirectRoom)
    && !threadRootId
    && adjustedInlineTotalCount === 1
    && filteredInlineReaders.length === 1;
  const maxAvatars = threadRootId ? THREAD_PANE_MAX_AVATARS : MAIN_TIMELINE_MAX_AVATARS;
  const visibleAvatars = filteredInlineReaders.slice(0, maxAvatars);
  const overflowCount = Math.max(0, adjustedInlineTotalCount - visibleAvatars.length);
  const useVirtualizedList = popoverReaders.length > VIRTUALIZE_THRESHOLD;
  const virtualListHeight = Math.min(
    POPOVER_MAX_LIST_HEIGHT_PX,
    popoverReaders.length * POPOVER_ROW_HEIGHT_PX,
  );

  return (
    <Popover open={popoverOpen} onOpenChange={handlePopoverOpenChange}>
      <SimpleTooltip
        content={tooltipText}
        delayDuration={300}
        open={!popoverOpen && tooltipOpen}
        onOpenChange={handleTooltipOpenChange}
      >
        <PopoverTrigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            size="inline"
            aria-haspopup="dialog"
            aria-label={ariaLabel}
            data-read-receipt-trigger=""
            className={cn(
              "pointer-events-auto inline-flex h-5 items-center rounded-full px-1",
              "transition-opacity duration-100 hover:bg-accent/60 motion-reduce:transition-none",
            )}
          >
            {isDirectSingleReader ? (
              <span className="inline-flex items-center gap-1" data-read-receipt-dm-seen="">
                <Avatar
                  size="xs"
                  animated={false}
                  clientId={clientId}
                  userId={firstReader.userId}
                  src={firstReader.avatarUrl}
                  alt=""
                  fallback={firstName}
                  fallbackColor={colorForSender(firstReader.userId)}
                  className="size-4! ring-1 ring-background after:hidden"
                  fallbackClassName="text-[9px] font-semibold"
                />
                <span className="text-[11px] leading-4 font-normal text-muted-foreground/80">
                  {t("timeline.readReceipts.seen", { defaultValue: "Seen" })}
                </span>
              </span>
            ) : (
              <span className="inline-flex items-center -space-x-1.5" data-read-receipt-avatars="">
                {visibleAvatars.map((reader) => (
                  <Avatar
                    key={reader.userId}
                    size="xs"
                    animated={false}
                    clientId={clientId}
                    userId={reader.userId}
                    src={reader.avatarUrl}
                    alt=""
                    fallback={readerDisplayName(reader)}
                    fallbackColor={colorForSender(reader.userId)}
                    className="size-4! ring-1 ring-background after:hidden"
                    fallbackClassName="text-[9px] font-semibold"
                  />
                ))}
                {overflowCount > 0 && (
                  <span
                    data-read-receipt-overflow=""
                    className="relative inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium tabular-nums text-muted-foreground ring-1 ring-background"
                  >
                    +{overflowCount}
                  </span>
                )}
              </span>
            )}
          </Button>
        </PopoverTrigger>
      </SimpleTooltip>

      <PopoverContent
        side="top"
        align="end"
        collisionPadding={12}
        className="w-72 p-0"
        data-read-receipt-popover=""
        onInteractOutside={handleInteractOutside}
        onPointerDownOutside={handleInteractOutside}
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
                  clientId={clientId}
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
                clientId={clientId}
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

export const ReadReceiptGroup = memo(ReadReceiptGroupComponent);
