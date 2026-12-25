import { create } from "zustand";
import type {
  TimelineEventReadReceipts,
  TimelineReadReceiptDelta,
  TimelineView,
} from "@/core/types";

export interface TimelineViewReadReceipts {
  generation: number;
  byEvent: Record<string, TimelineEventReadReceipts>;
}

interface PendingReceiptDeltas {
  generation: number;
  updatesByEventId: Map<string, TimelineReadReceiptDelta>;
}

interface TimelineReadReceiptsState {
  byView: Record<string, TimelineViewReadReceipts>;
  seedView: (
    view: TimelineView,
    generation: number,
    readReceipts?: Partial<Record<string, TimelineEventReadReceipts>>,
  ) => void;
  applyDeltas: (
    view: TimelineView,
    generation: number,
    updates: TimelineReadReceiptDelta[],
  ) => void;
  clearView: (view: TimelineView) => void;
  clearRoom: (clientId: string, roomId: string) => void;
  clearClient: (clientId: string) => void;
  clearAll: () => void;
}

const pendingDeltasByView = new Map<string, PendingReceiptDeltas>();

export function makeTimelineView(
  clientId: string,
  roomId: string,
  threadRootId?: string,
): TimelineView {
  if (threadRootId) {
    return {
      clientId,
      roomId,
      scope: { kind: "thread", root_event_id: threadRootId },
    };
  }
  return {
    clientId,
    roomId,
    scope: { kind: "room" },
  };
}

export function timelineViewKey(view: TimelineView): string {
  if (view.scope.kind === "thread") {
    return JSON.stringify([view.clientId, view.roomId, "thread", view.scope.root_event_id]);
  }
  return JSON.stringify([view.clientId, view.roomId, "room"]);
}

function keyMatchesRoom(key: string, clientId: string, roomId: string): boolean {
  try {
    const parsed = JSON.parse(key) as unknown;
    return Array.isArray(parsed) && parsed[0] === clientId && parsed[1] === roomId;
  } catch {
    return false;
  }
}

function keyMatchesClient(key: string, clientId: string): boolean {
  try {
    const parsed = JSON.parse(key) as unknown;
    return Array.isArray(parsed) && parsed[0] === clientId;
  } catch {
    return false;
  }
}

function normalizeInitialReceipts(
  readReceipts?: Partial<Record<string, TimelineEventReadReceipts>>,
): Record<string, TimelineEventReadReceipts> {
  const byEvent: Record<string, TimelineEventReadReceipts> = {};
  if (!readReceipts) return byEvent;
  for (const [eventId, summary] of Object.entries(readReceipts)) {
    if (summary && summary.readers.length > 0 && summary.totalCount > 0) {
      byEvent[eventId] = summary;
    }
  }
  return byEvent;
}

function applyReceiptUpdates(
  current: Record<string, TimelineEventReadReceipts>,
  updates: TimelineReadReceiptDelta[],
): { byEvent: Record<string, TimelineEventReadReceipts>; changed: boolean } {
  let next: Record<string, TimelineEventReadReceipts> | null = null;

  for (const delta of updates) {
    const target = next ?? current;
    if (delta.receipts === null || delta.receipts.readers.length === 0 || delta.receipts.totalCount === 0) {
      if (Object.prototype.hasOwnProperty.call(target, delta.eventId)) {
        if (!next) next = { ...current };
        delete next[delta.eventId];
      }
    } else {
      if (!next) next = { ...current };
      next[delta.eventId] = delta.receipts;
    }
  }

  return next ? { byEvent: next, changed: true } : { byEvent: current, changed: false };
}

const MAX_PENDING_DELTA_VIEWS = 16;
export const MAX_PENDING_DELTAS_PER_VIEW = 256;

function upsertPendingDeltas(
  target: Map<string, TimelineReadReceiptDelta>,
  updates: TimelineReadReceiptDelta[],
): void {
  for (const delta of updates) {
    if (target.has(delta.eventId)) {
      target.delete(delta.eventId);
    } else if (target.size >= MAX_PENDING_DELTAS_PER_VIEW) {
      const oldestEventId = target.keys().next().value;
      if (oldestEventId !== undefined) target.delete(oldestEventId);
    }
    target.set(delta.eventId, delta);
  }
}

function bufferPendingDeltas(
  key: string,
  generation: number,
  updates: TimelineReadReceiptDelta[],
): void {
  const existing = pendingDeltasByView.get(key);
  if (existing && existing.generation > generation) return;
  if (existing && existing.generation === generation) {
    upsertPendingDeltas(existing.updatesByEventId, updates);
    return;
  }
  if (!existing && pendingDeltasByView.size >= MAX_PENDING_DELTA_VIEWS) {
    const oldest = pendingDeltasByView.keys().next().value;
    if (oldest !== undefined) pendingDeltasByView.delete(oldest);
  }
  const updatesByEventId = new Map<string, TimelineReadReceiptDelta>();
  upsertPendingDeltas(updatesByEventId, updates);
  pendingDeltasByView.set(key, { generation, updatesByEventId });
}

export const useTimelineReadReceiptsStore = create<TimelineReadReceiptsState>((set) => ({
  byView: {},

  seedView: (view, generation, readReceipts) => {
    const key = timelineViewKey(view);
    set((state) => {
      const existing = state.byView[key];
      if (existing && existing.generation > generation) return state;

      let byEvent = normalizeInitialReceipts(readReceipts);
      const pending = pendingDeltasByView.get(key);
      if (pending) {
        if (pending.generation === generation) {
          byEvent = applyReceiptUpdates(
            byEvent,
            Array.from(pending.updatesByEventId.values()),
          ).byEvent;
          pendingDeltasByView.delete(key);
        } else if (pending.generation < generation) {
          pendingDeltasByView.delete(key);
        }
      }

      return {
        byView: {
          ...state.byView,
          [key]: { generation, byEvent },
        },
      };
    });
  },

  applyDeltas: (view, generation, updates) => {
    if (updates.length === 0) return;
    const key = timelineViewKey(view);
    set((state) => {
      const existing = state.byView[key];
      if (!existing) {
        bufferPendingDeltas(key, generation, updates);
        return state;
      }
      if (generation < existing.generation) return state;
      if (generation > existing.generation) {
        bufferPendingDeltas(key, generation, updates);
        return state;
      }

      const applied = applyReceiptUpdates(existing.byEvent, updates);
      if (!applied.changed) return state;

      return {
        byView: {
          ...state.byView,
          [key]: {
            generation: existing.generation,
            byEvent: applied.byEvent,
          },
        },
      };
    });
  },

  clearView: (view) => {
    const key = timelineViewKey(view);
    pendingDeltasByView.delete(key);
    set((state) => {
      if (!Object.prototype.hasOwnProperty.call(state.byView, key)) return state;
      const { [key]: _removed, ...byView } = state.byView;
      return { byView };
    });
  },

  clearRoom: (clientId, roomId) => {
    for (const key of Array.from(pendingDeltasByView.keys())) {
      if (keyMatchesRoom(key, clientId, roomId)) pendingDeltasByView.delete(key);
    }
    set((state) => {
      let changed = false;
      const byView: Record<string, TimelineViewReadReceipts> = {};
      for (const [key, value] of Object.entries(state.byView)) {
        if (keyMatchesRoom(key, clientId, roomId)) {
          changed = true;
        } else {
          byView[key] = value;
        }
      }
      return changed ? { byView } : state;
    });
  },

  clearClient: (clientId) => {
    for (const key of Array.from(pendingDeltasByView.keys())) {
      if (keyMatchesClient(key, clientId)) pendingDeltasByView.delete(key);
    }
    set((state) => {
      let changed = false;
      const byView: Record<string, TimelineViewReadReceipts> = {};
      for (const [key, value] of Object.entries(state.byView)) {
        if (keyMatchesClient(key, clientId)) {
          changed = true;
        } else {
          byView[key] = value;
        }
      }
      return changed ? { byView } : state;
    });
  },

  clearAll: () => {
    pendingDeltasByView.clear();
    set((state) => (Object.keys(state.byView).length === 0 ? state : { byView: {} }));
  },
}));

export function applyTimelineReadReceiptsUpdated(
  view: TimelineView,
  generation: number,
  updates: TimelineReadReceiptDelta[],
): void {
  useTimelineReadReceiptsStore.getState().applyDeltas(view, generation, updates);
}

export function clearTimelineReadReceiptsForClient(clientId: string): void {
  useTimelineReadReceiptsStore.getState().clearClient(clientId);
}
