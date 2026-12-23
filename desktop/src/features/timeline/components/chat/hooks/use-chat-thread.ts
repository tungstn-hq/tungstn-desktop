import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { TimelineEventData } from "@/core/types";
import type { ReadingPosition } from "../../../state/reading-position";
import { selectThreadDraftReply } from "../../../state/draft-store";
import { closeThread, openThread, useThreadReader, type ThreadTarget } from "../../../state/thread-reader";
import type { TimelinePanelHandle } from "../../messages/timeline-panel";
import { returnFromEventNavigation, useEventNavigation, useNavigationStore } from "@/features/navigation";

export function useChatThread(
  clientId: string, roomId: string, generation: number | undefined, enabled: boolean,
  panel: RefObject<TimelinePanelHandle | null>, roomItems: readonly unknown[], wide: boolean,
  reveal: (clientId: string, roomId: string, eventId: string) => boolean,
) {
  const current = useThreadReader((s) => s.reader);
  const active = enabled && current?.target.clientId === clientId && current.target.roomId === roomId
    && current.target.parentGeneration === generation ? current : null;
  const origin = useRef<{
    trigger: HTMLElement; id: string; compose: boolean; anchor: { eventId: string; viewportOffset: number } | null;
  } | null>(null);
  const restore = useRef(false);
  const requestedRead = useRef<ThreadTarget | undefined>(undefined);
  const takeOpenRead = useCallback((target: ThreadTarget) => {
    if (requestedRead.current !== target) return false;
    requestedRead.current = undefined;
    return true;
  }, []);
  const [ownsReading, setOwnsReading] = useState(false);
  const [unavailable, setUnavailable] = useState<ReadonlySet<string>>(new Set());

  useLayoutEffect(() => {
    setUnavailable(new Set());
    return () => {
      const target = useThreadReader.getState().reader?.target;
      if (target?.clientId === clientId && target.roomId === roomId && target.parentGeneration === generation) {
        closeThread(target);
      }
      requestedRead.current = undefined;
      origin.current = null;
      restore.current = false;
    };
  }, [clientId, roomId, generation, enabled]);

  useLayoutEffect(() => {
    if (!active) return;
    const root = active.target.scope.root_event_id;
    if (active.error) setUnavailable((previous) => previous.has(root) ? previous : new Set([...previous, root]));
    else if (active.generation !== undefined) setUnavailable((previous) => {
      if (!previous.has(root)) return previous;
      const next = new Set(previous);
      next.delete(root);
      return next;
    });
  }, [active?.error, active?.generation, active?.target]);

  const open = useCallback((id: string, trigger: HTMLElement, compose?: { reply: TimelineEventData | null }) => {
    if (!enabled || generation === undefined) return;
    // Choosing a thread manually supersedes a pending exact-event jump in this room.
    if (useEventNavigation.getState().request || useEventNavigation.getState().returning) {
      useEventNavigation.setState({ request: null, returning: null });
      useNavigationStore.setState(s => ({ revision: s.revision + 1, pending: null }));
    }
    const row = trigger.closest<HTMLElement>("[data-timeline-remote-event-id]");
    const reply = compose?.reply;
    if (reply) void selectThreadDraftReply(clientId, roomId, id, reply);
    origin.current = { compose: Boolean(compose), id: row?.dataset.timelineRemoteEventId ?? id, trigger, anchor: panel.current?.getViewportAnchor?.() ?? null };
    setOwnsReading(true);
    void openThread({ clientId, roomId, scope: { kind: "thread", root_event_id: id }, parentGeneration: generation });
    requestedRead.current = useThreadReader.getState().reader?.target;
  }, [clientId, enabled, generation, roomId, panel]);

  useLayoutEffect(() => {
    const anchor = origin.current?.anchor;
    if (!active || !ownsReading || !anchor) return;
    if (!panel.current?.restoreViewportAnchor?.(anchor, "parked")) reveal(clientId, roomId, anchor.eventId);
  }, [active?.target, ownsReading, panel, clientId, roomId, reveal, roomItems, wide]);

  const close = useCallback(() => {
    if (!active) return;
    restore.current = true;
    closeThread(active.target);
    if (active.target.navigationRevision !== undefined && useEventNavigation.getState().request?.status === "ready") returnFromEventNavigation();
  }, [active]);

  const openFocused = useCallback((rootId: string, eventId: string | undefined, navigationRevision: number, resumePosition?: ReadingPosition | null) => {
    if (!enabled || generation === undefined) return;
    origin.current = null;
    requestedRead.current = undefined;
    setOwnsReading(true);
    void openThread({ clientId, roomId, scope: { kind: "thread", root_event_id: rootId },
      parentGeneration: generation, focusEventId: eventId, navigationRevision, resumePosition });
  }, [clientId, enabled, generation, roomId]);

  useLayoutEffect(() => {
    const saved = origin.current;
    if (active || !restore.current || !saved) return;
    restore.current = false;
    if (saved.anchor) panel.current?.restoreViewportAnchor?.(saved.anchor);
    const button = saved.trigger.isConnected ? saved.trigger : panel.current?.findRow?.(saved.id);
    button?.focus({ preventScroll: true });
    origin.current = null;
    setOwnsReading(false);
  }, [active, panel]);
  return { active, takeOpenRead, composing: origin.current?.compose ?? false, entryId: origin.current?.id, open, openFocused, close, unavailable, ownsReading: Boolean(active) && ownsReading, setOwnsReading };
}
