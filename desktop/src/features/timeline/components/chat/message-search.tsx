import { forwardRef, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SearchField } from "@/components/search-field";
import { cn } from "@/lib/utils";
import * as roomBridge from "@/core/bridge/rooms";
import type {
  RoomSummary,
  SearchIndexStatus,
  SearchResponse,
  SearchResult,
  TimelineEventData,
} from "@/core/types";
import { useIgnoredUserIds } from "@/stores/ignored-users-store";
import { useRoomStore } from "@/stores/room-store";
import { useEventNavigation } from "@/features/navigation";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import {
  messageSearchBodyState,
  searchResultEventKey,
  searchScope,
  SEARCH_RESULT_PAGE_SIZE,
  type MessageSearchMode,
} from "./message-search-model";
import { MessageSearchBody } from "./message-search-body";
import { MessageSearchSheetHeader } from "./message-search-sheet-header";

interface MessageSearchProps {
  active: boolean;
  query: string;
  onQueryChange: (query: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  alwaysShowClear?: boolean;
  className?: string;
}

interface MessageSearchSheetProps {
  mode: MessageSearchMode;
  open: boolean;
  query: string;
  room: RoomSummary;
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
  onModeChange: (mode: MessageSearchMode) => void;
  onResultClick: (result: SearchResult, trigger?: HTMLElement) => void;
}

export const MessageSearch = forwardRef<HTMLInputElement, MessageSearchProps>(function MessageSearch(
  { active, query, onQueryChange, onSubmit, onClose, alwaysShowClear = false, className },
  ref,
) {
  const { t } = useTranslation();
  const label = t("timeline.search.placeholder", { defaultValue: "Search messages" });

  return (
    <form
      data-message-search
      className={cn("relative min-w-0 w-32 shrink sm:w-40 md:w-48 lg:w-64", className)}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <SearchField
        ref={ref}
        data-command-target="message-search"
        value={query}
        onValueChange={onQueryChange}
        onClear={onClose}
        showClear={alwaysShowClear || Boolean(query || active)}
        isActive={active}
        label={label}
        clearLabel={t("timeline.search.actions.close", { defaultValue: "Close search" })}
        className="rounded-md"
      />
    </form>
  );
});

export function MessageSearchSheet({
  mode,
  open,
  query,
  room,
  roomEmoticonMap,
  onModeChange,
  onResultClick,
}: MessageSearchSheetProps) {
  const rooms = useRoomStore((state) => state.rooms);
  const [response, setResponse] = useState<SearchResponse | null>(null);
  const [status, setStatus] = useState<SearchIndexStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hydratedEvents, setHydratedEvents] = useState<Map<string, TimelineEventData>>(() => new Map());
  const [resultPage, setResultPage] = useState(0);
  const searchRunRef = useRef(0);
  const hydrationRequestedKeysRef = useRef<Set<string>>(new Set());
  const trimmedQuery = query.trim();
  const returning = useEventNavigation((state) => state.returning);
  const ignoredUserIds = useIgnoredUserIds(room.client_id);

  const roomsById = useMemo(() => {
    const map = new Map<string, RoomSummary>();
    for (const entry of rooms) {
      map.set(entry.room_id, entry);
    }
    return map;
  }, [rooms]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    roomBridge
      .getSearchIndexStatus(room.client_id)
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch(() => {
        if (!cancelled) setStatus(null);
      });

    return () => {
      cancelled = true;
    };
  }, [open, room.client_id]);

  useEffect(() => {
    const runId = searchRunRef.current + 1;
    searchRunRef.current = runId;
    setError(null);
    setResponse(null);
    setResultPage(0);

    if (!open || trimmedQuery.length < 2) {
      setLoading(false);
      return;
    }

    setLoading(true);
    const timeout = window.setTimeout(() => {
      void roomBridge
        .searchMessages(
          room.client_id,
          trimmedQuery,
          searchScope(mode, room.room_id),
          SEARCH_RESULT_PAGE_SIZE,
        )
        .then((next) => {
          if (searchRunRef.current !== runId) return;
          setResponse(next);
          setError(null);
        })
        .catch((err) => {
          if (searchRunRef.current !== runId) return;
          setError(err instanceof Error ? err.message : "Search failed");
        })
        .finally(() => {
          if (searchRunRef.current === runId) {
            setLoading(false);
          }
        });
    }, 250);

    return () => {
      window.clearTimeout(timeout);
    };
  }, [mode, open, room.client_id, room.room_id, trimmedQuery]);

  useEffect(() => {
    setHydratedEvents(new Map());
    hydrationRequestedKeysRef.current.clear();
    setResultPage(0);
  }, [mode, room.client_id, room.room_id, trimmedQuery]);

  const filteredResults = useMemo(() => {
    if (!response) return [];
    return response.results.filter((result) => !ignoredUserIds.has(result.senderId));
  }, [ignoredUserIds, response]);

  const visibleResults = useMemo(() => {
    const pageStart = resultPage * SEARCH_RESULT_PAGE_SIZE;
    return filteredResults.slice(pageStart, pageStart + SEARCH_RESULT_PAGE_SIZE);
  }, [filteredResults, resultPage]);

  // Re-run the search on return so edits and redactions remain authoritative,
  // then restore the invoking row even when it was on a later result page.
  useEffect(() => {
    if (!returning?.searchEventId || returning.clientId !== room.client_id || returning.destination.kind !== "room"
      || returning.destination.roomId !== room.room_id || returning.searchUnavailable || !open || !response || loading || loadingMore) return;
    const index = filteredResults.findIndex((result) => result.eventId === returning.searchEventId);
    if (index >= 0) { setResultPage(Math.floor(index / SEARCH_RESULT_PAGE_SIZE)); return; }
    if (!response.handle || !response.hasMore) {
      useEventNavigation.setState({ returning: { ...returning, searchUnavailable: true } });
      return;
    }
    const run = searchRunRef.current;
    setLoadingMore(true);
    void roomBridge.searchMessagesNext(room.client_id, response.handle).then((next) => {
      if (searchRunRef.current === run) setResponse({ ...next, results: [...response.results, ...next.results] });
    }).catch(() => {
      if (useEventNavigation.getState().returning === returning) useEventNavigation.setState({ returning: { ...returning, searchUnavailable: true } });
    }).finally(() => { if (searchRunRef.current === run) setLoadingMore(false); });
  }, [filteredResults, loading, loadingMore, open, response, returning, room.client_id, room.room_id]);

  useEffect(() => {
    if (!open || visibleResults.length === 0) return undefined;

    const pendingByRoom = new Map<string, string[]>();
    for (const result of visibleResults) {
      const key = searchResultEventKey(result.roomId, result.eventId);
      if (hydratedEvents.has(key) || hydrationRequestedKeysRef.current.has(key)) continue;

      hydrationRequestedKeysRef.current.add(key);
      const eventIds = pendingByRoom.get(result.roomId);
      if (eventIds) {
        eventIds.push(result.eventId);
      } else {
        pendingByRoom.set(result.roomId, [result.eventId]);
      }
    }

    if (pendingByRoom.size === 0) return undefined;

    let cancelled = false;
    void Promise.all(
      Array.from(pendingByRoom, async ([resultRoomId, eventIds]) => {
        try {
          const events = await roomBridge.hydrateSearchResults(
            room.client_id,
            resultRoomId,
            eventIds,
          );
          return { roomId: resultRoomId, events };
        } catch {
          return { roomId: resultRoomId, events: [] };
        }
      }),
    ).then((groups) => {
      if (cancelled) return;
      setHydratedEvents((current) => {
        const next = new Map(current);
        for (const group of groups) {
          for (const event of group.events) {
            const eventId = event.remote_event_id ?? event.event_or_transaction_id;
            next.set(searchResultEventKey(group.roomId, eventId), event);
          }
        }
        return next;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [hydratedEvents, open, visibleResults, room.client_id]);

  if (!open) {
    return null;
  }

  const indexingActive = Boolean(status && (
    status.pendingCheckpoints > 0
    || status.currentRoomId
  ));
  const warnings = response?.warnings ?? [];
  const pageStart = resultPage * SEARCH_RESULT_PAGE_SIZE;
  const pageEnd = pageStart + SEARCH_RESULT_PAGE_SIZE;
  const hasPreviousPage = resultPage > 0;
  const hasLoadedNextPage = pageEnd < filteredResults.length;
  const hasRemoteNextPage = Boolean(response?.hasMore && response.handle);
  const hasNextPage = hasLoadedNextPage || hasRemoteNextPage;
  const paginationVisible = filteredResults.length > 0 && (hasPreviousPage || hasNextPage);
  const paginationStart = filteredResults.length > 0 ? pageStart + 1 : 0;
  const paginationEnd = Math.min(pageEnd, filteredResults.length);
  const bodyState = messageSearchBodyState({
    trimmedQuery,
    loading,
    error,
    hasResults: filteredResults.length > 0,
  });

  const handlePreviousPage = () => {
    setResultPage((page) => Math.max(0, page - 1));
  };

  const handleNextPage = async () => {
    if (!response || loadingMore) return;
    if (hasLoadedNextPage) {
      setResultPage((page) => page + 1);
      return;
    }
    if (!response.handle || !response.hasMore) return;

    setLoadingMore(true);
    setError(null);
    try {
      const next = await roomBridge.searchMessagesNext(room.client_id, response.handle);
      setResponse({
        ...next,
        results: [...response.results, ...next.results],
      });
      if (next.results.length > 0) {
        setResultPage((page) => page + 1);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Search failed");
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <div className="pointer-events-none absolute inset-0 z-30 flex justify-end">
      <aside className="pointer-events-auto flex h-full w-full max-w-[26rem] animate-in slide-in-from-right-6 fade-in-0 flex-col border-l border-border bg-background/98 shadow-2xl duration-150">
        <MessageSearchSheetHeader
          indexingActive={indexingActive}
          mode={mode}
          trimmedQuery={trimmedQuery}
          warnings={warnings}
          onModeChange={onModeChange}
        />
        <div className="min-h-0 flex-1">
          <MessageSearchBody
            bodyState={bodyState}
            error={error}
            results={visibleResults}
            resultContext={{
              clientId: room.client_id,
              currentRoomId: room.room_id,
              hydratedEvents,
              mode,
              roomEmoticonMap,
              roomsById,
            }}
            pagination={{
              end: paginationEnd,
              hasNextPage,
              hasPreviousPage,
              loadingMore,
              page: resultPage,
              start: paginationStart,
              visible: paginationVisible,
              onNextPage: () => { void handleNextPage(); },
              onPreviousPage: handlePreviousPage,
            }}
            onOpenResult={onResultClick}
          />
        </div>
      </aside>
    </div>
  );
}
