import type { TimelineDiff } from "@/core/types";
import type { RoomTimeline } from "./timeline-room-state";

/** A subscription can publish before its open reply crosses IPC. Hold those
 * batches until its exact snapshot is installed; discard retired generations. */
export function createTimelineSubscriptionDelivery({ getTimeline, apply }: {
  getTimeline: (clientId: string, roomId: string) => RoomTimeline | undefined;
  apply: (clientId: string, roomId: string, diffs: TimelineDiff[]) => void;
}) {
  const pending = new Map<string, Map<number, TimelineDiff[]>>();
  const keyFor = (clientId: string, roomId: string) => JSON.stringify([clientId, roomId]);
  return {
    receive(clientId: string, roomId: string, diffs: TimelineDiff[], generation?: number) {
      const timeline = getTimeline(clientId, roomId);
      if (!timeline) return;
      if (generation === undefined) { apply(clientId, roomId, diffs); return; }
      if (timeline.lifecycle === "ready") {
        if (generation === timeline.generation) apply(clientId, roomId, diffs);
        return;
      }
      const key = keyFor(clientId, roomId);
      const generations = pending.get(key) ?? new Map<number, TimelineDiff[]>();
      generations.set(generation, [...(generations.get(generation) ?? []), ...diffs]);
      pending.set(key, generations);
    },
    installed(clientId: string, roomId: string, generation?: number) {
      const key = keyFor(clientId, roomId);
      const diffs = generation === undefined ? undefined : pending.get(key)?.get(generation);
      pending.delete(key);
      if (diffs?.length) apply(clientId, roomId, diffs);
    },
    clear(clientId: string, roomId: string) { pending.delete(keyFor(clientId, roomId)); },
    clearAll() { pending.clear(); },
  };
}
