import { create } from "zustand";
import { readPosition, type ReadingPosition } from "./reading-position";
import { CoreCommandError } from "@/core/bridge/common";
import type { ThreadRootChange, TimelineDiff, TimelineEventData, TimelineItemData, TimelineView } from "@/core/types";
import { closeThreadTimeline, openThreadTimeline, openRoomTimelineAroundEvent, paginateBackward, paginateForward, resolveThreadRoot, unsubscribe } from "@/core/bridge/rooms";
import { eventItems, normalizeTimelineItem, timelineItemId } from "../model/timeline-normalize";
import { applyTimelineDiffBatch } from "./timeline-state-ops";
import { useTimelineReadReceiptsStore } from "./timeline-read-receipts-store";

export interface ThreadTarget extends TimelineView {
  scope: { kind: "thread"; root_event_id: string };
  parentGeneration: number;
  focusEventId?: string;
  /** Omit to resume the stored position. Pass null to open at the live edge. */
  resumePosition?: ReadingPosition | null;
  navigationRevision?: number;
}

export interface ThreadReader {
  target: ThreadTarget;
  root?: { state: "unavailable" | "failed" | "redacted" } | { state: "loading"; event?: TimelineEventData }
    | { state: "ready"; event: TimelineEventData };
  generation?: number;
  items: TimelineItemData[];
  paging: boolean;
  pageDirection?: "backward" | "forward";
  hitStart: boolean;
  hitEnd?: boolean;
  error?: "open" | "page" | "unavailable";
}

export const useThreadReader = create<{ reader: ThreadReader | null }>(() => ({ reader: null }));
const pendingDiffs = new Map<number, TimelineDiff[]>();
const pendingRootRedactions = new Set<number>();
// A rapid reopen must wait for the previous close to cross the concurrent IPC dispatcher.
const retiring = new Map<string, Promise<void>>();
const viewKey = (target: ThreadTarget) => JSON.stringify([target.clientId, target.roomId, target.scope.root_event_id]);
let opening: Promise<void> | undefined;

function matches(view: TimelineView, target: ThreadTarget) {
  return view.clientId === target.clientId && view.roomId === target.roomId
    && view.scope.kind === "thread" && view.scope.root_event_id === target.scope.root_event_id;
}

function update(target: ThreadTarget, patch: Partial<ThreadReader>) {
  useThreadReader.setState(({ reader }) => reader?.target === target
    ? { reader: { ...reader, ...patch } } : {});
}

function apply(items: TimelineItemData[], diffs: TimelineDiff[], roomId: string) {
  if (!diffs.length) return items;
  return applyTimelineDiffBatch({
    roomId, items, diffs,
    previousItemsById: new Map(items.map((item) => [timelineItemId(item), item])),
    previousEventsById: new Map(eventItems(items).map((event) => [event.timeline_item_id, event])),
  });
}

function rootIn(items: TimelineItemData[], target: ThreadTarget) {
  return items.find((item) => item.type === "Event" && item.event.remote_event_id === target.scope.root_event_id);
}

export function receiveThreadDiffs(view: TimelineView, generation: number, diffs: TimelineDiff[]) {
  const { reader } = useThreadReader.getState();
  if (!reader || !matches(view, reader.target)) return;
  if (reader.generation === generation) {
    const items = apply(reader.items, diffs, view.roomId);
    const root = rootIn(items, reader.target);
    // Once the stream owns the root, retire any older detached lookup.
    let nextRoot = reader.root;
    if (root?.type === "Event" && root.event.is_redacted) nextRoot = { state: "redacted" };
    else if (root && nextRoot?.state !== "redacted") nextRoot = undefined;
    update(reader.target, { items, root: nextRoot });
  } else if (reader.generation === undefined && !reader.error) {
    pendingDiffs.set(generation, [...(pendingDiffs.get(generation) ?? []), ...diffs]);
  }
}

function isUnavailable(error: unknown) {
  return error instanceof CoreCommandError && (error.httpStatusCode === 403 || error.httpStatusCode === 404);
}

export async function loadThreadRoot(target: ThreadTarget, refresh = false) {
  const reader = useThreadReader.getState().reader;
  if (reader?.target !== target || reader.generation === undefined || reader.root?.state === "redacted" || (!refresh && reader.root?.state === "loading")) return;
  const root = reader.root;
  const event = root?.state === "ready" || root?.state === "loading" ? root.event : undefined;
  const pending = { state: "loading", event } as const;
  update(target, { root: pending });
  try {
    const resolved = await resolveThreadRoot(target, reader.generation);
    if (useThreadReader.getState().reader?.root !== pending) return;
    if (resolved?.remote_event_id !== target.scope.root_event_id) update(target, { root: { state: "unavailable" } });
    else update(target, { root: resolved.is_redacted ? { state: "redacted" } : { state: "ready", event: resolved } });
  } catch (error) {
    if (useThreadReader.getState().reader?.root === pending) {
      update(target, { root: { state: isUnavailable(error) ? "unavailable" : "failed" } });
    }
  }
}

export function threadRootChanged(view: TimelineView, generation: number, change: ThreadRootChange) {
  const reader = useThreadReader.getState().reader;
  if (!reader || !matches(view, reader.target)) return;
  if (reader.generation !== generation) {
    if (reader.generation === undefined && !reader.error && change === "Redacted") pendingRootRedactions.add(generation);
    return;
  }
  if (change === "Redacted") {
    update(reader.target, { root: { state: "redacted" } });
    return;
  }
  const root = reader.root;
  if (!root || root.state === "redacted" || rootIn(reader.items, reader.target)) return;
  const affected = root.state === "loading" || change === "Edited" || (root.state === "ready" &&
    (change === "KeysReceived" ? root.event.content.type === "Encrypted" : root.event.is_edited));
  if (affected) void loadThreadRoot(reader.target, true);
}

export function closeThread(target: ThreadTarget) {
  const { reader } = useThreadReader.getState();
  if (reader?.target !== target) return;
  useThreadReader.setState({ reader: null });
  useTimelineReadReceiptsStore.getState().clearView(target);
  pendingDiffs.clear();
  pendingRootRedactions.clear();
  const close = closeThreadTimeline(target, reader.generation).catch(() => undefined);
  const key = viewKey(target);
  const done = Promise.all([retiring.get(key), opening, close]).then(() => undefined);
  retiring.set(key, done);
  void done.then(() => { if (retiring.get(key) === done) retiring.delete(key); });
  opening = undefined;
}

export function openThread(request: ThreadTarget) {
  const target = { ...request };
  if (!target.focusEventId && target.resumePosition === undefined) {
    target.resumePosition = readPosition(target.clientId, target.roomId, target.scope.root_event_id) ?? undefined;
  }
  const previous = useThreadReader.getState().reader;
  if (previous) closeThread(previous.target);
  pendingDiffs.clear();
  pendingRootRedactions.clear();
  // An event-focused SDK thread requires a reply. The root itself uses the ordinary reader.
  const eventId = target.resumePosition?.mode === "history" ? target.resumePosition.eventId : target.focusEventId;
  const anchor = eventId === target.scope.root_event_id ? undefined : eventId;
  useThreadReader.setState({ reader: { target, items: [], hitStart: false, hitEnd: !anchor, paging: false } });
  opening = (retiring.get(viewKey(target)) ?? Promise.resolve()).then(async () => {
    if (useThreadReader.getState().reader?.target !== target) return;
    try {
      let centered = Boolean(anchor);
      let opened;
      if (anchor) {
        try {
          opened = await openRoomTimelineAroundEvent(target.clientId, target.roomId, anchor, null, target.scope, target.parentGeneration);
        } catch (error) {
          if (!target.resumePosition || target.focusEventId) throw error;
          if (useThreadReader.getState().reader?.target !== target) return;
          // A redacted or undecryptable anchor may no longer confirm its thread relation.
          // The scoped reader can still page the thread and offer recovery at its boundary.
          centered = false;
        }
      }
      opened ??= await openThreadTimeline(target, target.parentGeneration);
      if (useThreadReader.getState().reader?.target !== target || !matches(opened.view, target)) {
        await unsubscribe(opened.subscriptionId);
        update(target, { error: "open" });
        return;
      }
      const items = apply(opened.initialItems.map(normalizeTimelineItem),
        pendingDiffs.get(opened.generation) ?? [], target.roomId);
      const root = rootIn(items, target);
      const deleted = pendingRootRedactions.has(opened.generation) || (root?.type === "Event" && root.event.is_redacted);
      pendingDiffs.clear();
      pendingRootRedactions.clear();
      useTimelineReadReceiptsStore.getState().seedView(opened.view, opened.generation, opened.readReceipts);
      update(target, { items, hitEnd: !centered, generation: opened.generation, root: deleted ? { state: "redacted" } : undefined });
    } catch (error) {
      update(target, { error: isUnavailable(error) ? "unavailable" : "open" });
    }
  });
  return opening;
}

export async function pageThread(target: ThreadTarget, direction: "backward" | "forward" = "backward") {
  const { reader } = useThreadReader.getState();
  if (reader?.target !== target || reader.generation === undefined || reader.paging
    || (direction === "backward" ? reader.hitStart : reader.hitEnd !== false)) return false;
  update(target, { paging: true, pageDirection: direction, error: undefined });
  try {
    const page = await (direction === "backward" ? paginateBackward : paginateForward)(target.clientId, target.roomId, {
      scope: target.scope, generation: reader.generation, limit: 20,
    });
    if (useThreadReader.getState().reader?.target !== target || !matches(page.view, target) || page.generation !== reader.generation) return false;
    update(target, direction === "backward" ? { hitStart: page.hitBoundary } : { hitEnd: page.hitBoundary });
    return true;
  } catch (error) {
    update(target, { error: isUnavailable(error) ? "unavailable" : "page" });
    return false;
  } finally {
    update(target, { paging: false });
  }
}
