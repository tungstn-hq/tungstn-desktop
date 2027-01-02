import { useEffect, useEffectEvent, useRef, useState } from "react";
import { listRoomThreads } from "@/core/bridge/rooms";
import { onCoreEvent } from "@/core/bridge/events";
import type { RoomThreadSummary, TimelineEventData } from "@/core/types";

type Source = "server" | "loaded";
type Request = "first" | "more" | "refresh";
export interface RoomThreadsListState {
  source?: Source;
  rows: RoomThreadSummary[];
  next: string | null;
  busy: boolean;
  failed?: Request;
  redactedIds?: ReadonlySet<string>;
  latestEventIds?: ReadonlyMap<string, string>;
}

export interface UseRoomThreadsOptions {
  enabled?: boolean;
  ownUserId?: string | null;
  ignoredUserIds?: ReadonlySet<string>;
  seedFromLoaded?: boolean;
}

interface LiveUnreadMarker {
  eventId?: string;
  timestamp: number;
  hasMention: boolean;
}

const initial: RoomThreadsListState = { rows: [], next: null, busy: true };
const idle: RoomThreadsListState = { rows: [], next: null, busy: false };

// The homeserver orders each page by recent activity, even when it omits a bundled summary.
function mergePage(rows: RoomThreadSummary[], page: RoomThreadSummary[], prepend: boolean) {
  const merged = new Map<string, RoomThreadSummary>();
  for (const row of prepend ? [...page, ...rows] : [...rows, ...page]) {
    const existing = merged.get(row.rootId);
    if (!existing) {
      merged.set(row.rootId, row);
      continue;
    }
    const [newer, older] = row.latestActivity > existing.latestActivity ? [row, existing] : [existing, row];
    const latestReply = (older.latestReply?.timestamp ?? -1) > (newer.latestReply?.timestamp ?? -1)
      ? older.latestReply : newer.latestReply ?? older.latestReply;
    merged.set(row.rootId, {
      ...newer,
      hasUnread: prepend ? existing.hasUnread : newer.hasUnread,
      hasMention: prepend ? existing.hasMention : newer.hasMention,
      rootSender: newer.rootSender ?? older.rootSender,
      latestReply,
      content: older.content?.type === "Redacted" ? older.content : newer.content ?? older.content,
    });
  }
  return [...merged.values()];
}

function applyActivity(rows: RoomThreadSummary[], rootId: string, timestamp: number) {
  const previous = rows.find((row) => row.rootId === rootId);
  if (previous && previous.latestActivity >= timestamp) return rows;
  const row: RoomThreadSummary = previous
    ? { ...previous, latestActivity: timestamp }
    : {
      rootId,
      content: null,
      rootSender: null,
      latestReply: null,
      latestActivity: timestamp,
      hasUnread: false,
      hasMention: false,
    };
  const rest = rows.filter((entry) => entry.rootId !== rootId);
  const index = rest.findIndex((entry) => entry.latestActivity <= timestamp);
  rest.splice(index === -1 ? rest.length : index, 0, row);
  return rest;
}

function rememberRead(store: Map<string, Set<string>>, rootId: string, eventId: string) {
  let set = store.get(rootId);
  if (!set) {
    set = new Set();
    store.set(rootId, set);
  }
  set.add(eventId);
}

export function useRoomThreads(
  clientId: string,
  roomId: string,
  roomEvents?: ReadonlyMap<string, TimelineEventData>,
  options: UseRoomThreadsOptions = {},
) {
  const enabled = (options.enabled ?? true) && Boolean(clientId) && Boolean(roomId);
  const seedFromLoaded = options.seedFromLoaded ?? false;
  const scopeKey = enabled ? JSON.stringify([clientId, roomId]) : "";
  const [scoped, setScoped] = useState<{ key: string; state: RoomThreadsListState }>(() => ({
    key: scopeKey,
    state: enabled ? initial : idle,
  }));
  const run = useRef<(request: Request) => void>(() => {});
  const rememberRedactions = useRef<(ids: string[]) => void>(() => {});
  const republish = useRef<() => void>(() => {});
  const getIdentity = useEffectEvent(() => ({
    ownUserId: options.ownUserId ?? null,
    ignoredUserIds: options.ignoredUserIds,
  }));

  useEffect(() => {
    if (!enabled) {
      setScoped((previous) => (previous.key === "" && previous.state === idle ? previous : { key: "", state: idle }));
      run.current = () => {};
      rememberRedactions.current = () => {};
      republish.current = () => {};
      return;
    }

    let active = true;
    let current = initial;
    let fetching = false;
    let refreshNeeded = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let deferredServerRaf: number | undefined;
    let deferredServerTimer: ReturnType<typeof setTimeout> | undefined;
    const activity = new Map<string, number>();
    const liveUnread = new Map<string, LiveUnreadMarker>();
    const serverUnread = new Map<string, { hasUnread: boolean; hasMention: boolean }>();
    const locallyRead = new Map<string, Set<string>>();
    let redacted = new Set<string>();
    const visited = new Set<string>();

    function reconcileRow(row: RoomThreadSummary): RoomThreadSummary {
      const { ownUserId, ignoredUserIds } = getIdentity();
      const rootDeleted = redacted.has(row.rootId) && row.content?.type !== "Redacted";
      const originalReply = row.latestReply;
      const replyDeleted = Boolean(
        originalReply && redacted.has(originalReply.eventId) && originalReply.content.type !== "Redacted",
      );
      const reply = replyDeleted && originalReply
        ? { ...originalReply, content: { type: "Redacted" as const } }
        : originalReply;
      const content = rootDeleted ? ({ type: "Redacted" } as const) : row.content;

      const replyIsRedacted = reply?.content.type === "Redacted";
      const replyIsOwn = Boolean(reply && ownUserId && reply.sender.userId === ownUserId);
      const replyIsIgnored = Boolean(reply && ignoredUserIds?.has(reply.sender.userId));
      const readIds = locallyRead.get(row.rootId);
      const replyLocallyRead = Boolean(reply && readIds?.has(reply.eventId));

      let live = liveUnread.get(row.rootId);
      if (live && live.eventId && (readIds?.has(live.eventId) || redacted.has(live.eventId))) {
        liveUnread.delete(row.rootId);
        live = undefined;
      }
      if (live && reply && (replyIsOwn || replyIsIgnored || replyIsRedacted) && reply.timestamp >= live.timestamp) {
        liveUnread.delete(row.rootId);
        live = undefined;
      }

      let hasUnread = Boolean(row.hasUnread);
      let hasMention = Boolean(row.hasUnread && row.hasMention);
      if (replyIsRedacted || replyIsOwn || replyIsIgnored || replyLocallyRead) {
        hasUnread = false;
        hasMention = false;
      }
      if (live && (!reply || live.timestamp >= reply.timestamp)) {
        hasUnread = true;
        hasMention = hasMention || live.hasMention;
      }

      if (
        !rootDeleted
        && !replyDeleted
        && Boolean(row.hasUnread) === hasUnread
        && Boolean(row.hasMention) === hasMention
      ) {
        return row;
      }
      return { ...row, content, latestReply: reply, hasUnread, hasMention };
    }

    function clearRowUnread(rows: RoomThreadSummary[], targetRootId: string): RoomThreadSummary[] {
      return rows.map((row) => (
        row.rootId === targetRootId ? { ...row, hasUnread: false, hasMention: false } : row
      ));
    }

    function publish(next: RoomThreadsListState) {
      // A server page or a local scan may have started before a synced redaction or local read.
      const rows = next.rows.map(reconcileRow);
      let latestEventIds: Map<string, string> | undefined;
      for (const row of rows) {
        const live = liveUnread.get(row.rootId);
        if (live?.eventId && (!row.latestReply || live.timestamp >= row.latestReply.timestamp)) {
          latestEventIds ??= new Map();
          latestEventIds.set(row.rootId, live.eventId);
        }
      }
      const { latestEventIds: _previousLatestEventIds, ...base } = next;
      const withRows = redacted.size ? { ...base, redactedIds: redacted, rows } : { ...base, rows };
      current = latestEventIds ? { ...withRows, latestEventIds } : withRows;
      if (active) setScoped({ key: scopeKey, state: current });
    }

    function addRedactions(ids: string[]) {
      if (ids.every((id) => redacted.has(id))) return null;
      redacted = new Set([...redacted, ...ids]);
      const clearedRoots = new Set<string>();
      for (const [rootId, marker] of liveUnread) {
        if (marker.eventId && redacted.has(marker.eventId)) {
          liveUnread.delete(rootId);
          clearedRoots.add(rootId);
        }
      }
      return clearedRoots;
    }

    function recordRedactions(ids: string[]) {
      const clearedRoots = addRedactions(ids);
      if (!clearedRoots) return;
      if (clearedRoots.size === 0) {
        publish(current);
        return;
      }
      const rows = current.rows.map((row) => {
        if (!clearedRoots.has(row.rootId)) return row;
        const base = serverUnread.get(row.rootId);
        return {
          ...row,
          hasUnread: base?.hasUnread ?? false,
          hasMention: base?.hasMention ?? false,
        };
      });
      publish({ ...current, rows });
      if (current.source !== undefined || fetching) refreshSoon();
    }

    function pruneConfirmedReads(rows: RoomThreadSummary[]) {
      for (const row of rows) {
        const reply = row.latestReply;
        if (!reply) continue;
        const live = liveUnread.get(row.rootId);
        const coversLive = Boolean(
          live
          && (
            (live.eventId && reply.eventId === live.eventId)
            || reply.timestamp > live.timestamp
            || (!live.eventId && reply.timestamp >= live.timestamp)
          ),
        );
        if (live && coversLive && (!row.hasUnread || row.hasMention || !live.hasMention)) {
          liveUnread.delete(row.rootId);
        }
        if (!row.hasUnread) {
          const readIds = locallyRead.get(row.rootId);
          if (readIds?.delete(reply.eventId) && readIds.size === 0) {
            locallyRead.delete(row.rootId);
          }
        }
      }
    }

    function cancelDeferredServerLoad() {
      if (deferredServerRaf !== undefined && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(deferredServerRaf);
      }
      deferredServerRaf = undefined;
      if (deferredServerTimer !== undefined) {
        clearTimeout(deferredServerTimer);
      }
      deferredServerTimer = undefined;
    }

    function scheduleDeferredServerLoad() {
      cancelDeferredServerLoad();
      const trigger = () => {
        deferredServerTimer = undefined;
        if (!active) return;
        void load("first");
      };
      if (typeof requestAnimationFrame === "function") {
        deferredServerRaf = requestAnimationFrame(() => {
          deferredServerRaf = undefined;
          if (!active) return;
          deferredServerTimer = setTimeout(trigger, 0);
        });
      } else {
        deferredServerTimer = setTimeout(trigger, 0);
      }
    }

    function refreshSoon() {
      refreshNeeded = true;
      if (refreshTimer || fetching) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void load("refresh");
      }, 150);
    }

    async function load(request: Request, loadOptions?: { seedLocal?: boolean }) {
      if (fetching || !active) return;
      const from = request === "more" ? current.next : null;
      if (request === "more" && from === null) return;
      const seedLocal = loadOptions?.seedLocal === true;
      cancelDeferredServerLoad();
      fetching = true;
      if (request !== "more") refreshNeeded = false;
      publish({ ...current, busy: true, failed: undefined });
      let shouldDeferServerRefresh = false;
      try {
        const loadedOnly = seedLocal || (request === "refresh" && current.source === "loaded");
        const page = await listRoomThreads(clientId, roomId, from, loadedOnly);
        if (!active) return;
        const deleted: string[] = [];
        for (const row of page.rows) {
          serverUnread.set(row.rootId, {
            hasUnread: Boolean(row.hasUnread),
            hasMention: Boolean(row.hasUnread && row.hasMention),
          });
          if (row.content?.type === "Redacted") deleted.push(row.rootId);
          if (row.latestReply?.content.type === "Redacted") deleted.push(row.latestReply.eventId);
        }
        addRedactions(deleted);
        pruneConfirmedReads(page.rows);
        if (page.source === "loaded") {
          if (seedLocal) {
            let rows = page.rows;
            for (const [root, timestamp] of activity) rows = applyActivity(rows, root, timestamp);
            publish({ source: undefined, rows, next: null, busy: true });
            shouldDeferServerRefresh = true;
          } else {
            activity.clear();
            visited.clear();
            publish({ source: "loaded", rows: page.rows, next: null, busy: false });
          }
        } else {
          const refreshing = request === "refresh" && current.source === "server";
          const previous = current.source === "server" && request !== "first" ? current.rows : [];
          let rows = mergePage(previous, page.rows, refreshing);
          for (const [root, timestamp] of activity) rows = applyActivity(rows, root, timestamp);
          // A refreshed head does not replace the continuation of pages already consumed.
          const next = refreshing && visited.size ? current.next : page.next;
          if (from !== null && next !== null && (next === from || visited.has(next))) {
            publish({ ...current, rows, busy: false, failed: "more" });
          } else {
            if (from !== null) visited.add(from);
            publish({ source: "server", rows, next, busy: false });
          }
        }
      } catch {
        if (active) {
          if (seedLocal) {
            shouldDeferServerRefresh = true;
          } else {
            publish({ ...current, busy: false, failed: request });
          }
        }
      } finally {
        fetching = false;
        if (active) {
          if (refreshNeeded) {
            refreshSoon();
          } else if (shouldDeferServerRefresh) {
            scheduleDeferredServerLoad();
          }
        }
      }
    }

    const unlisten = onCoreEvent((event) => {
      if (event.domain === "ResyncNeeded") {
        if (current.source !== undefined || fetching) refreshSoon();
        return;
      }
      if (event.domain === "RoomEventRedacted") {
        const { client_id, room_id, event_id } = event.payload;
        if (client_id === clientId && room_id === roomId) recordRedactions([event_id]);
        return;
      }
      if (event.domain === "ThreadReadReceiptUpdated") {
        const { client_id, room_id, root_id, event_id } = event.payload;
        if (client_id !== clientId || room_id !== roomId) return;
        if (root_id) {
          rememberRead(locallyRead, root_id, event_id);
          const known = current.rows.find((row) => row.rootId === root_id);
          const live = liveUnread.get(root_id);
          const matchesLive = Boolean(live && live.eventId === event_id);
          const hasNewerLive = Boolean(
            live
            && !matchesLive
            && (!known?.latestReply || live.timestamp >= known.latestReply.timestamp),
          );
          if (matchesLive || (known?.latestReply?.eventId === event_id && !hasNewerLive)) {
            liveUnread.delete(root_id);
            serverUnread.set(root_id, { hasUnread: false, hasMention: false });
            publish({
              ...current,
              rows: clearRowUnread(current.rows, root_id),
            });
            if (fetching) refreshSoon();
          } else if (fetching || known?.hasUnread || live) {
            refreshSoon();
          }
        } else {
          liveUnread.clear();
          serverUnread.clear();
          if (fetching || current.rows.some((row) => row.hasUnread)) refreshSoon();
        }
        return;
      }
      if (event.domain === "Notification") {
        const { client_id, room_id, id, thread_root_id, mentions_user, sender_id, timestamp } = event.payload;
        if (client_id !== clientId || room_id !== roomId || !thread_root_id || !mentions_user) return;
        const { ownUserId, ignoredUserIds } = getIdentity();
        if ((ownUserId && sender_id === ownUserId) || ignoredUserIds?.has(sender_id)) return;
        if (locallyRead.get(thread_root_id)?.has(id) || redacted.has(id)) return;
        const known = current.rows.find((row) => row.rootId === thread_root_id);
        if (
          known?.latestReply
          && !known.hasUnread
          && (known.latestReply.eventId === id || known.latestReply.timestamp > timestamp)
        ) {
          return;
        }
        const previous = liveUnread.get(thread_root_id);
        liveUnread.set(thread_root_id, {
          eventId: previous && previous.timestamp > timestamp ? previous.eventId : id,
          timestamp: Math.max(previous?.timestamp ?? 0, timestamp),
          hasMention: true,
        });
        publish({ ...current, rows: applyActivity(current.rows, thread_root_id, timestamp) });
        return;
      }
      if (event.domain !== "ThreadListActivity") return;
      const { client_id, room_id, root_id, timestamp, event_id, sender_id, mentions_user } = event.payload;
      if (client_id !== clientId || room_id !== roomId) return;
      const { ownUserId, ignoredUserIds } = getIdentity();
      const isOwn = Boolean(ownUserId && sender_id && sender_id === ownUserId);
      const isIgnored = Boolean(sender_id && ignoredUserIds?.has(sender_id));
      const alreadyRead = Boolean(event_id && locallyRead.get(root_id)?.has(event_id));
      const isRedacted = Boolean(event_id && redacted.has(event_id));
      const known = current.rows.find((row) => row.rootId === root_id);
      const alreadyKnownRead = Boolean(
        known
        && !known.hasUnread
        && known.latestReply
        && (
          (event_id && known.latestReply.eventId === event_id)
          || known.latestReply.timestamp > timestamp
        ),
      );

      let unreadChanged = false;
      if (isOwn) {
        serverUnread.set(root_id, { hasUnread: false, hasMention: false });
        unreadChanged = liveUnread.delete(root_id) || Boolean(known?.hasUnread);
      } else if (sender_id && !isIgnored && !alreadyRead && !isRedacted && !alreadyKnownRead) {
        const previous = liveUnread.get(root_id);
        if (!previous || timestamp >= previous.timestamp) {
          const nextMarker: LiveUnreadMarker = {
            eventId: event_id ?? (previous && timestamp === previous.timestamp ? previous.eventId : undefined),
            timestamp,
            hasMention: Boolean(previous?.hasMention || mentions_user),
          };
          unreadChanged = !previous
            || previous.eventId !== nextMarker.eventId
            || previous.timestamp !== nextMarker.timestamp
            || previous.hasMention !== nextMarker.hasMention;
          liveUnread.set(root_id, nextMarker);
        } else if (mentions_user && !previous.hasMention) {
          liveUnread.set(root_id, { ...previous, hasMention: true });
          unreadChanged = true;
        }
      }

      if (current.source === "loaded") {
        if (current.rows.some((row) => row.rootId === root_id)) {
          publish({
            ...current,
            rows: isOwn ? clearRowUnread(current.rows, root_id) : current.rows,
          });
        }
        refreshSoon();
        return;
      }
      const distinctFromKnown = !known?.latestReply
        || known.latestReply.timestamp < timestamp
        || !event_id
        || known.latestReply.eventId !== event_id;
      if ((activity.get(root_id) ?? -1) >= timestamp) {
        if (isOwn || mentions_user || unreadChanged) {
          const nextRows = isOwn
            ? clearRowUnread(current.rows, root_id)
            : known
              ? current.rows
              : applyActivity(current.rows, root_id, timestamp);
          publish({ ...current, rows: nextRows });
        }
        if (unreadChanged && !isOwn && distinctFromKnown) refreshSoon();
        return;
      }
      activity.set(root_id, timestamp);
      const moved = applyActivity(current.rows, root_id, timestamp);
      publish({
        ...current,
        rows: isOwn ? clearRowUnread(moved, root_id) : moved,
      });
      if (!known?.latestReply || known.latestReply.timestamp < timestamp || (unreadChanged && !isOwn && distinctFromKnown)) {
        refreshSoon();
      }
    });
    run.current = (request) => { void load(request); };
    rememberRedactions.current = recordRedactions;
    republish.current = () => publish(current);
    if (seedFromLoaded) {
      void load("first", { seedLocal: true });
    } else {
      void load("first");
    }
    return () => {
      active = false;
      clearTimeout(refreshTimer);
      cancelDeferredServerLoad();
      unlisten();
    };
  }, [clientId, roomId, enabled, scopeKey, seedFromLoaded]);

  useEffect(() => {
    if (!enabled || !roomEvents) return;
    const ids: string[] = [];
    for (const event of roomEvents.values()) {
      if ((event.is_redacted || event.content.type === "Redacted") && event.remote_event_id) ids.push(event.remote_event_id);
    }
    if (ids.length) rememberRedactions.current(ids);
  }, [clientId, roomId, enabled, roomEvents]);

  useEffect(() => {
    if (enabled) republish.current();
  }, [enabled, options.ownUserId, options.ignoredUserIds]);

  const state = !enabled ? idle : scoped.key === scopeKey ? scoped.state : initial;
  return { state, load: (request: Request) => run.current(request) };
}

export type RoomThreadsController = ReturnType<typeof useRoomThreads>;
