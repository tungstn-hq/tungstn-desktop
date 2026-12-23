import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import { getRoomThreadCard } from "@/core/bridge/rooms";
import type { TimelineItemData } from "@/core/types";
import type { ThreadCardUpdate } from "../thread-room-projection";

const empty: ReadonlyMap<string, ThreadCardUpdate> = new Map();

/** Keeps thread summary cards fresh for roots mounted in the current room window. */
export function useThreadCardUpdates(
  clientId: string,
  roomId: string,
  generation: number,
  enabled: boolean,
  items: TimelineItemData[],
  openRootId?: string,
  ignored?: ReadonlySet<string>,
) {
  const scope = JSON.stringify([clientId, roomId, generation]);
  const [result, setResult] = useState({ scope: "", cards: empty });
  const refresh = useRef<(id: string) => void>(() => {});
  const syncWindow = useRef<() => void>(() => {});
  const windowIds = useMemo(() => {
    const mounted = new Set<string>();
    const cards = new Set<string>();
    const needsAggregate = new Set<string>();
    for (const item of items) {
      if (item.type !== "Event") continue;
      const event = item.event;
      const id = event.remote_event_id;
      if (!id) continue;
      mounted.add(id);
      if (event.is_redacted || ignored?.has(event.sender_id)) continue;
      if (event.thread_reply_count) {
        cards.add(id);
        if (event.latest_thread_reply?.state !== "Ready") needsAggregate.add(id);
      }
    }
    return { mounted, cards, needsAggregate };
  }, [items, ignored]);
  const currentWindow = useEffectEvent(() => windowIds);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const cards = new Map<string, ThreadCardUpdate>();
    const attempted = new Set<string>();
    const pending = new Set<string>();
    const loading = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isMounted = (id: string) => currentWindow().mounted.has(id);

    function drain() {
      timer = undefined;
      if (!active) return;
      for (const id of pending) {
        if (loading.size >= 3) break;
        if (loading.has(id)) continue;
        pending.delete(id);
        if (!isMounted(id)) continue;
        loading.add(id);
        void getRoomThreadCard(clientId, roomId, id).catch(() => undefined).then((aggregate) => {
          if (!active || pending.has(id) || !isMounted(id)) return;
          if (aggregate === undefined) return;
          if (aggregate) cards.set(id, { count: aggregate.count, latest: aggregate.latest });
          else cards.delete(id);
          setResult({ scope, cards: new Map(cards) });
        }).finally(() => {
          loading.delete(id);
          if (active && pending.size && !timer) timer = setTimeout(drain, 0);
        });
      }
    }
    function queue(id: string) {
      if (!active || !isMounted(id)) return;
      pending.add(id);
      if (!timer) timer = setTimeout(drain, 120);
    }
    refresh.current = queue;
    syncWindow.current = () => {
      const { needsAggregate } = currentWindow();
      for (const id of attempted) if (!needsAggregate.has(id)) attempted.delete(id);
      for (const id of needsAggregate) {
        if (attempted.has(id)) continue;
        attempted.add(id);
        queue(id);
      }
      let evicted = false;
      for (const id of cards.keys()) if (!isMounted(id)) evicted = cards.delete(id);
      if (evicted) setResult({ scope, cards: new Map(cards) });
    };
    const stop = onCoreEvent((event) => {
      if (event.domain === "ResyncNeeded") {
        currentWindow().cards.forEach(queue);
        return;
      }
      if (event.domain !== "ThreadListActivity" && event.domain !== "RoomEventRedacted"
        && event.domain !== "RoomPreviewChanged") return;
      if (event.payload.client_id !== clientId || event.payload.room_id !== roomId) return;
      if (event.domain === "ThreadListActivity") queue(event.payload.root_id);
      else currentWindow().cards.forEach(queue);
    });
    return () => {
      active = false;
      clearTimeout(timer);
      refresh.current = () => {};
      syncWindow.current = () => {};
      stop();
    };
  }, [clientId, roomId, enabled, scope]);
  useEffect(() => { syncWindow.current(); }, [scope, enabled, windowIds]);
  useEffect(() => {
    if (!enabled || !openRootId) return;
    const refreshRoot = refresh.current;
    return () => refreshRoot(openRootId);
  }, [scope, enabled, openRootId]);
  return enabled && result.scope === scope ? result.cards : empty;
}
