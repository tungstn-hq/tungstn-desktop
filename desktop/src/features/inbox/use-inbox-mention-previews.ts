import { useEffect, useRef, useState } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import { getRoomEventPreview } from "@/core/bridge/rooms";
import type { TimelineReplyEventData } from "@/core/types";
import type { InboxRow } from "./inbox-model";

export type MentionPreview = TimelineReplyEventData | "loading" | "deleted" | "unavailable";

interface MentionTarget {
  key: string;
  roomId: string;
  eventId: string;
}

interface PreviewState {
  clientId: string;
  previews: ReadonlyMap<string, MentionPreview>;
}

const EMPTY_PREVIEWS: ReadonlyMap<string, MentionPreview> = new Map();
const PARALLEL_PREVIEWS = 4;

export function mentionPreviewKey(clientId: string, roomId: string, eventId: string): string {
  return JSON.stringify([clientId, roomId, eventId]);
}

function collectTargets(clientId: string, rows: InboxRow[]): MentionTarget[] {
  const targets: MentionTarget[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const mention = row.mention;
    if (!mention || mention.clientId !== clientId) continue;
    const key = mentionPreviewKey(clientId, mention.roomId, mention.eventId);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ key, roomId: mention.roomId, eventId: mention.eventId });
  }
  return targets;
}

export function useInboxMentionPreviews(
  clientId: string,
  rows: InboxRow[],
  enabled: boolean,
): ReadonlyMap<string, MentionPreview> {
  const [state, setState] = useState<PreviewState>({ clientId: "", previews: EMPTY_PREVIEWS });
  const controllerRef = useRef<{
    clientId: string;
    sync: (nextEnabled: boolean, nextTargets: MentionTarget[]) => void;
  } | null>(null);

  useEffect(() => {
    if (!clientId) {
      controllerRef.current = null;
      setState((current) => (
        current.clientId !== "" || current.previews.size > 0
          ? { clientId: "", previews: EMPTY_PREVIEWS }
          : current
      ));
      return;
    }

    let active = true;
    let isEnabled = false;
    let running = 0;
    let activeTargets = new Map<string, MentionTarget>();
    const knownTargets = new Map<string, MentionTarget>();
    const previews = new Map<string, MentionPreview>();
    const pending = new Set<string>();
    const requests = new Map<string, symbol>();
    const deleted = new Set<string>();

    function publish() {
      if (active) {
        setState({ clientId, previews: new Map(previews) });
      }
    }

    function evict(key: string): boolean {
      pending.delete(key);
      requests.delete(key);
      knownTargets.delete(key);
      return previews.delete(key);
    }

    function enqueue(target: MentionTarget): boolean {
      const { key } = target;
      knownTargets.set(key, target);
      requests.delete(key);
      pending.delete(key);
      if (deleted.has(key)) {
        if (previews.get(key) === "deleted") return false;
        previews.set(key, "deleted");
        return true;
      }
      const changed = previews.get(key) !== "loading";
      previews.set(key, "loading");
      pending.add(key);
      return changed;
    }

    function loadPreviews() {
      while (active && isEnabled && running < PARALLEL_PREVIEWS && pending.size > 0) {
        const key = pending.values().next().value!;
        pending.delete(key);
        const target = activeTargets.get(key);
        if (!target) continue;
        const request = Symbol();
        requests.set(key, request);
        running += 1;
        void getRoomEventPreview(clientId, target.roomId, target.eventId)
          .catch(() => null)
          .then((preview) => {
            if (!active || requests.get(key) !== request) return;
            requests.delete(key);
            if (preview?.is_redacted || preview?.content.type === "Redacted") {
              deleted.add(key);
            }
            let nextPreview: MentionPreview;
            if (deleted.has(key)) {
              nextPreview = "deleted";
            } else if (preview) {
              nextPreview = preview;
            } else {
              nextPreview = "unavailable";
            }
            previews.set(key, nextPreview);
            publish();
          })
          .finally(() => {
            running -= 1;
            loadPreviews();
          });
      }
    }

    function invalidateOrRequeue(key: string): boolean {
      if (isEnabled && activeTargets.has(key)) {
        return enqueue(activeTargets.get(key)!);
      }
      if (deleted.has(key)) return false;
      return evict(key);
    }

    function sync(nextEnabled: boolean, nextTargets: MentionTarget[]) {
      isEnabled = nextEnabled;
      let changed = false;

      if (!nextEnabled) {
        activeTargets = new Map();
        for (const key of Array.from(pending)) {
          pending.delete(key);
          if (previews.get(key) === "loading" && evict(key)) changed = true;
        }
        for (const key of Array.from(requests.keys())) {
          requests.delete(key);
          if (previews.get(key) === "loading" && evict(key)) changed = true;
        }
        if (changed) publish();
        return;
      }

      const nextActive = new Map<string, MentionTarget>();
      for (const target of nextTargets) {
        if (!nextActive.has(target.key)) {
          nextActive.set(target.key, target);
        }
      }
      activeTargets = nextActive;

      for (const key of Array.from(pending)) {
        if (!activeTargets.has(key)) {
          pending.delete(key);
          if (previews.get(key) === "loading" && evict(key)) changed = true;
        }
      }
      for (const key of Array.from(requests.keys())) {
        if (!activeTargets.has(key)) {
          requests.delete(key);
          if (previews.get(key) === "loading" && evict(key)) changed = true;
        }
      }

      for (const target of activeTargets.values()) {
        if (!previews.has(target.key)) {
          if (enqueue(target)) changed = true;
        }
      }

      if (changed) publish();
      loadPreviews();
    }

    controllerRef.current = { clientId, sync };
    setState({ clientId, previews: EMPTY_PREVIEWS });

    const unsubscribe = onCoreEvent((event) => {
      if (event.domain === "ResyncNeeded") {
        let changed = false;
        for (const key of Array.from(previews.keys())) {
          if (!isEnabled || !activeTargets.has(key)) {
            if (!deleted.has(key) && evict(key)) changed = true;
          }
        }
        if (isEnabled) {
          for (const target of activeTargets.values()) {
            if (enqueue(target)) changed = true;
          }
        }
        if (changed) publish();
        if (isEnabled) loadPreviews();
        return;
      }

      if (event.domain !== "RoomEventRedacted" && event.domain !== "RoomPreviewChanged") return;
      if (event.payload.client_id !== clientId) return;

      if (event.domain === "RoomEventRedacted") {
        const redactedKey = mentionPreviewKey(clientId, event.payload.room_id, event.payload.event_id);
        deleted.add(redactedKey);
        let changed = false;
        if (previews.has(redactedKey) || activeTargets.has(redactedKey)) {
          pending.delete(redactedKey);
          requests.delete(redactedKey);
          if (previews.get(redactedKey) !== "deleted") {
            previews.set(redactedKey, "deleted");
            changed = true;
          }
          const activeTarget = activeTargets.get(redactedKey);
          if (activeTarget) knownTargets.set(redactedKey, activeTarget);
        }
        for (const [key, preview] of Array.from(previews.entries())) {
          if (key === redactedKey) continue;
          const target = knownTargets.get(key);
          if (!target || target.roomId !== event.payload.room_id) continue;
          // Redacting an edit replacement can revert an edited message in the same room.
          if (preview === "loading" || (typeof preview === "object" && preview.is_edited)) {
            if (invalidateOrRequeue(key)) changed = true;
          }
        }
        if (changed) publish();
        if (isEnabled) loadPreviews();
        return;
      }

      let changed = false;
      const { room_id: roomId, event_id: eventId } = event.payload;
      if (eventId !== null) {
        const targetKey = mentionPreviewKey(clientId, roomId, eventId);
        if (previews.has(targetKey) || (isEnabled && activeTargets.has(targetKey))) {
          if (invalidateOrRequeue(targetKey)) changed = true;
        }
      } else {
        for (const [key, preview] of Array.from(previews.entries())) {
          const target = knownTargets.get(key);
          if (!target || target.roomId !== roomId) continue;
          if (
            preview === "loading"
            || preview === "unavailable"
            || (typeof preview === "object" && preview.content.type === "Encrypted")
          ) {
            if (invalidateOrRequeue(key)) changed = true;
          }
        }
      }
      if (changed) publish();
      if (isEnabled) loadPreviews();
    });

    return () => {
      active = false;
      if (controllerRef.current?.clientId === clientId) {
        controllerRef.current = null;
      }
      unsubscribe();
    };
  }, [clientId]);

  useEffect(() => {
    if (!clientId || controllerRef.current?.clientId !== clientId) return;
    controllerRef.current.sync(enabled, enabled ? collectTargets(clientId, rows) : []);
  }, [clientId, enabled, rows]);

  return enabled && state.clientId === clientId ? state.previews : EMPTY_PREVIEWS;
}
