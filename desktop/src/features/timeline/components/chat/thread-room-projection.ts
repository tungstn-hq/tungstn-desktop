import type { TimelineEventData, TimelineItemData, TimelineReplyEventData } from "@/core/types";

export interface ThreadCardSummary {
  count: number | null;
  latest: TimelineReplyEventData | null;
  hasUnread?: boolean;
  hasMention?: boolean;
}

export type ThreadCardUpdate = Pick<ThreadCardSummary, "count" | "latest">;

export interface ThreadUnreadState {
  hasMention: boolean;
}

export interface TimelineThreadCard extends ThreadCardSummary {
  context?: { rootId: string; original: TimelineReplyEventData | null };
}

function readableOriginal(event: TimelineReplyEventData | null | undefined, ignored: ReadonlySet<string>) {
  if (!event || event.is_redacted || ignored.has(event.sender_id)) return null;
  return ["State", "Redacted", "Encrypted", "RtcNotification", "RtcDecline"].includes(event.content.type) ? null : event;
}

/** Projects thread summary cards onto in-window roots and hides stray threaded replies. */
export function projectThreadRoots(
  items: TimelineItemData[],
  ignored: ReadonlySet<string>,
  focusedEventId: string | null,
  unavailable: ReadonlySet<string>,
  editingEventId?: string | null,
  openRootId?: string,
  updates?: ReadonlyMap<string, ThreadCardUpdate>,
  unreadThreads?: ReadonlyMap<string, ThreadUnreadState>,
) {
  const cards = new Map<string, TimelineThreadCard>();
  const known = new Set<string>();
  const inWindow = new Map<string, TimelineEventData>();
  const quotedRoots = new Map<string, TimelineReplyEventData>();
  const loaded = new Map<string, TimelineEventData>();
  for (const item of items) {
    if (item.type !== "Event") continue;
    const reply = item.event;
    if (reply.remote_event_id) inWindow.set(reply.remote_event_id, reply);
    const root = reply.thread_root_event_id;
    if (!root || reply.content.type === "Encrypted" || reply.is_redacted || ignored.has(reply.sender_id)) continue;
    known.add(root);
    if (reply.reply_to_event_id === root && reply.reply_details?.state === "Ready") {
      quotedRoots.set(root, reply.reply_details.event);
    }
    if (reply.is_remote && reply.timestamp >= (loaded.get(root)?.timestamp ?? 0)) {
      loaded.set(root, reply);
    }
  }
  for (const item of items) {
    if (item.type !== "Event") continue;
    const e = item.event;
    const id = e.remote_event_id;
    if (!id || id === editingEventId || !e.is_remote || !readableOriginal(e, ignored)) continue;
    const updated = updates?.get(id);
    const count = updated?.count ?? e.thread_reply_count ?? null;
    if (!count && !known.has(id)) continue;
    const history = e.latest_thread_reply?.state === "Ready" ? e.latest_thread_reply.event : null;
    const inRoom = loaded.get(id);
    const latest = updated?.count != null ? updated.latest
      : inRoom && (!history || inRoom.timestamp >= history.timestamp) ? inRoom : history;
    const unread = unreadThreads?.get(id);
    cards.set(id, {
      count: count || null,
      latest: latest && !latest.is_redacted && !ignored.has(latest.sender_id) ? latest : null,
      ...(unread ? { hasUnread: true, hasMention: unread.hasMention } : {}),
    });
  }
  const mountedRoots = new Set(cards.keys());
  return {
    cards,
    items: items.filter((item) => {
      if (item.type !== "Event") return true;
      const e = item.event;
      const rootId = e.thread_root_event_id;
      const id = e.remote_event_id;
      if (!rootId) return true;
      if (!e.is_remote) return rootId !== openRootId;
      if (!id || e.content.type === "Encrypted" || mountedRoots.has(id)) return true;
      const retainReply = id === focusedEventId || id === editingEventId || unavailable.has(rootId);
      if (!retainReply) return false;
      if (e.is_redacted || ignored.has(e.sender_id)) return true;

      const preview = inWindow.get(rootId) ?? quotedRoots.get(rootId);
      const original = readableOriginal(preview, ignored);
      const summary = mountedRoots.has(rootId) ? cards.get(rootId) : updates?.get(rootId);
      const latest = summary?.count != null ? summary.latest : loaded.get(rootId);
      const unread = unreadThreads?.get(rootId);
      cards.set(id, {
        context: { rootId, original },
        count: summary?.count ?? null,
        latest: latest && !ignored.has(latest.sender_id) && !latest.is_redacted ? latest : null,
        ...(unread ? { hasUnread: true, hasMention: unread.hasMention } : {}),
      });
      return true;
    }),
  };
}
