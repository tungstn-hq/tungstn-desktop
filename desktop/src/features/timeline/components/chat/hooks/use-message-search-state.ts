import { useCallback, useLayoutEffect } from "react";
import { create } from "zustand";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import { openFocusedEvent, useEventNavigation } from "@/features/navigation";
import type { SearchResult } from "@/core/types";
import type { MessageSearchMode } from "../message-search-model";

interface SearchState { query: string; mode: MessageSearchMode; open: boolean }
const empty: SearchState = { query: "", mode: "room", open: false };
const useSearchState = create<{ rooms: Record<string, SearchState> }>(() => ({ rooms: {} }));
registerActiveWorkspaceResetter("message-search", () => useSearchState.setState({ rooms: {} }));

export function useMessageSearchState({
  clientId,
  roomId,
}: {
  clientId: string;
  roomId: string;
}) {
  const key = JSON.stringify([clientId, roomId]);
  const { query, mode, open } = useSearchState((state) => state.rooms[key] ?? empty);
  const update = useCallback((patch: Partial<SearchState>) => {
    useSearchState.setState(({ rooms }) => ({ rooms: { ...rooms, [key]: { ...(rooms[key] ?? empty), ...patch } } }));
  }, [key]);

  const returning = useEventNavigation(state => state.returning);
  const ready = useEventNavigation(state => state.request?.status === "ready" ? state.request.revision : undefined);
  useLayoutEffect(() => {
    if (returning?.clientId === clientId && returning.destination.kind === "room" && returning.destination.roomId === roomId) {
      update(returning.search ? { ...returning.search, open: true } : empty);
    }
  }, [clientId, returning?.revision, roomId, update]);
  useLayoutEffect(() => { if (ready !== undefined) update({ open: false }); }, [ready, update]);

  const handleQueryChange = useCallback((nextQuery: string) => {
    update({ query: nextQuery, open: nextQuery.trim().length >= 2 });
  }, [update]);

  const handleSubmit = useCallback(() => {
    update({ open: query.trim().length >= 2 });
  }, [query, update]);

  const handleClose = useCallback(() => {
    update({ query: "", open: false });
  }, [update]);

  const handleResultClick = useCallback((result: SearchResult, trigger?: HTMLElement) => {
    if (!clientId) return;
    openFocusedEvent(clientId, result.roomId, result.eventId, trigger);
  }, [clientId]);
  const setMode = useCallback((next: MessageSearchMode) => update({ mode: next }), [update]);

  return {
    handleClose,
    handleQueryChange,
    handleResultClick,
    handleSubmit,
    mode,
    open,
    query,
    setMode,
  };
}
