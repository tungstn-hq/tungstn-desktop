import { useLayoutEffect, useRef } from "react";
import { useEventNavigation, useNavigationStore } from "@/features/navigation";
import type { ReadingPosition } from "../../../state/reading-position";
import { closeThread, useThreadReader } from "../../../state/thread-reader";

export function useResolvedEventNavigation({ clientId, roomId, generation, ready, openThread, focusMain, clearFocus }: {
  clientId: string;
  roomId: string;
  generation: number | undefined;
  ready: boolean;
  openThread: (rootId: string, eventId: string | undefined, revision: number, position?: ReadingPosition | null) => void;
  focusMain: (clientId: string, roomId: string, eventId: string, viewportOffset?: number, restoreLatest?: boolean, exact?: boolean) => void;
  clearFocus: (clientId: string, roomId: string) => void;
}) {
  const request = useEventNavigation((state) => state.request);
  const returning = useEventNavigation((state) => state.returning);
  const revision = useNavigationStore((state) => state.revision);
  const pending = useNavigationStore((state) => state.pending);
  const handled = useRef<string | null>(null);
  const result = request?.result;
  const requestMatches = request?.status === "ready" && request.revision === revision
    && result?.view.clientId === clientId && result.view.roomId === roomId;
  const returnMatches = returning?.revision === revision && returning.clientId === clientId
    && returning.destination.kind === "room" && returning.destination.roomId === roomId
    && Boolean(returning.threadRootId);
  const scope = returnMatches ? { kind: "thread" as const, root_event_id: returning!.threadRootId! } : result?.view.scope;
  const eventId = returnMatches ? returning!.timelineEventId : result?.displayEventId;
  const threadPosition = returnMatches ? returning?.threadPosition : undefined;
  const inThread = Boolean((requestMatches || returnMatches) && scope?.kind === "thread");
  useLayoutEffect(() => {
    const reader = useThreadReader.getState().reader;
    if (reader && ((reader.target.navigationRevision !== undefined && reader.target.navigationRevision !== revision)
      || (returning?.revision === revision && !returning.threadRootId))) closeThread(reader.target);
    if ((!requestMatches && !returnMatches) || !ready || pending || generation === undefined) return;
    const key = `${revision}:${inThread ? generation : "main"}`;
    if (handled.current === key) return;
    handled.current = key;
    if (!returnMatches) clearFocus(clientId, roomId);
    if (inThread && scope?.kind === "thread") {
      if (threadPosition) openThread(scope.root_event_id, eventId, revision, threadPosition);
      else openThread(scope.root_event_id, eventId, revision);
    } else {
      if (reader) closeThread(reader.target);
      if (eventId) focusMain(clientId, roomId, eventId, undefined, undefined, true);
    }
  }, [clearFocus, clientId, eventId, focusMain, generation, inThread, requestMatches, returnMatches, openThread, pending, ready, scope, revision, roomId, threadPosition, returning]);
  return inThread;
}
