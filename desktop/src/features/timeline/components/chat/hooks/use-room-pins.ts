import { useEffect, useEffectEvent, useRef, useState } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import { getRoomPinPreview, listRoomPins, setRoomPin } from "@/core/bridge/rooms";
import type { TimelineReplyEventData } from "@/core/types";

export type PinPreview = TimelineReplyEventData | "loading" | "deleted" | "unavailable";
interface PinState {
  scope: string;
  ids: string[] | null;
  previews: ReadonlyMap<string, PinPreview>;
  failed: boolean;
  pendingId: string | null;
  writeFailed: boolean;
}

const initial: PinState = { scope: "", ids: null, previews: new Map(), failed: false, pendingId: null, writeFailed: false };
const PARALLEL_PREVIEWS = 4;

export function useRoomPins(clientId: string, roomId: string, enabled: boolean, panelOpen: boolean, onWriteError: () => void) {
  const scope = JSON.stringify([clientId, roomId]);
  const [state, setState] = useState<PinState>(initial);
  const observing = enabled || (state.scope === scope && state.pendingId !== null);
  const actions = useRef<{
    scope: string;
    retry: () => void;
    showPreviews: (show: boolean) => void;
    setPinned: (id: string, pinned: boolean) => void;
  } | null>(null);
  const reportFailure = useEffectEvent(onWriteError);
  useEffect(() => {
    if (!observing) return;
    let active = true;
    let showPreviews = false;
    let revision = 0;
    let ids: string[] | null = null;
    let failed = false;
    let pendingId: string | null = null;
    let writeFailed = false;
    let running = 0;
    const previews = new Map<string, PinPreview>();
    const pending = new Set<string>();
    const requests = new Map<string, symbol>();
    const deleted = new Set<string>();
    function publish() {
      if (active) setState({ scope, ids, previews: new Map(previews), failed, pendingId, writeFailed });
    }
    function enqueue(id: string) {
      requests.delete(id);
      if (deleted.has(id)) {
        previews.set(id, "deleted");
      } else {
        previews.set(id, "loading");
        pending.add(id);
      }
    }
    function loadPreviews() {
      while (active && running < PARALLEL_PREVIEWS && pending.size) {
        const id = pending.values().next().value!;
        pending.delete(id);
        const request = Symbol();
        requests.set(id, request);
        running++;
        void getRoomPinPreview(clientId, roomId, id).catch(() => null).then(preview => {
          if (!active || requests.get(id) !== request) return;
          requests.delete(id);
          if (preview?.is_redacted || preview?.content.type === "Redacted") deleted.add(id);
          previews.set(id, deleted.has(id) ? "deleted" : preview ?? "unavailable");
          publish();
        }).finally(() => {
          running--;
          loadPreviews();
        });
      }
    }
    function replace(next: string[]) {
      ids = next;
      failed = false;
      const members = new Set(next);
      for (const id of previews.keys()) {
        if (!members.has(id)) {
          previews.delete(id);
          pending.delete(id);
          requests.delete(id);
        }
      }
      if (showPreviews) {
        for (const id of members) if (!previews.has(id)) enqueue(id);
      }
      publish();
      loadPreviews();
    }
    function read() {
      const started = ++revision;
      failed = false;
      publish();
      void listRoomPins(clientId, roomId).then(next => {
        if (active && started === revision) replace(next);
      }).catch(() => {
        if (active && started === revision) { failed = true; publish(); }
      });
    }
    function refresh() {
      for (const id of previews.keys()) enqueue(id);
      read();
      loadPreviews();
    }
    function setPinned(id: string, pinned: boolean) {
      if (!active || !ids || pendingId !== null) return;
      const started = ++revision;
      pendingId = id;
      writeFailed = false;
      publish();
      void setRoomPin(clientId, roomId, id, pinned).then(next => {
        // A newer sync takes precedence over the server's response to this edit.
        if (active && started === revision) replace(next);
      }).catch(() => {
        if (active) {
          writeFailed = true;
          reportFailure();
        }
      }).finally(() => {
        pendingId = null;
        publish();
      });
    }
    actions.current = {
      scope, retry: refresh, setPinned,
      showPreviews(show) {
        if (showPreviews === show) return;
        showPreviews = show;
        if (!show) {
          previews.clear();
          pending.clear();
          requests.clear();
        } else if (ids) {
          for (const id of new Set(ids)) if (!previews.has(id)) enqueue(id);
          loadPreviews();
        }
        publish();
      },
    };
    // Register before starting the read. A later state event always wins, even [].
    const unsubscribe = onCoreEvent(event => {
      if (event.domain === "ResyncNeeded") { refresh(); return; }
      if (event.domain !== "RoomPinsChanged" && event.domain !== "RoomEventRedacted"
        && event.domain !== "RoomPreviewChanged") return;
      if (event.payload.client_id !== clientId || event.payload.room_id !== roomId) return;
      if (event.domain === "RoomPinsChanged") {
        revision++;
        replace(event.payload.event_ids);
        return;
      }
      const id = event.payload.event_id;
      if (event.domain === "RoomEventRedacted") {
        deleted.add(event.payload.event_id);
        for (const [key, preview] of previews) {
          // A redacted replacement can invalidate the excerpt of a different pin.
          if (key === id || preview === "loading" || (typeof preview === "object" && preview.is_edited)) {
            pending.delete(key);
            enqueue(key);
          }
        }
        // A redaction of the pin state itself can clear membership without
        // another m.room.pinned_events event arriving in the timeline.
        read();
      } else if (id !== null) {
        if (previews.has(id)) enqueue(id);
      } else {
        for (const [key, preview] of previews) {
          if (preview === "loading" || preview === "unavailable" ||
            (typeof preview === "object" && preview.content.type === "Encrypted")) enqueue(key);
        }
      }
      publish();
      loadPreviews();
    });
    read();
    return () => { active = false; actions.current = null; unsubscribe(); };
  }, [clientId, roomId, scope, observing]);

  useEffect(() => { actions.current?.showPreviews(panelOpen); }, [scope, observing, panelOpen]);
  return {
    state: enabled && state.scope === scope ? state : initial,
    retry: () => { if (actions.current?.scope === scope) actions.current.retry(); },
    setPinned: (id: string, pinned: boolean) => {
      if (actions.current?.scope === scope) actions.current.setPinned(id, pinned);
    },
  };
}
