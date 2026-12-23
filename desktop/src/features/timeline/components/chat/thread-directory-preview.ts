import type { EventContent, RoomThreadReply, RoomThreadSender, RoomThreadSummary, TimelineEventData, TimelineReplyEventData } from "@/core/types";

interface LoadedThread {
  latest: TimelineEventData;
  senders: Map<string, RoomThreadSender>;
}

function author(event: TimelineReplyEventData, fallback?: RoomThreadSender | null): RoomThreadSender {
  const known = fallback?.userId === event.sender_id ? fallback : undefined;
  const name = event.sender_name && event.sender_name !== event.sender_id ? event.sender_name : known?.name || event.sender_id;
  return { userId: event.sender_id, name, avatarUrl: event.sender_avatar_url ?? known?.avatarUrl ?? null };
}

function readable(content: EventContent | null | undefined): boolean {
  return !!content && !["Encrypted", "Redacted", "State", "RtcNotification", "RtcDecline"].includes(content.type);
}

export function indexThreadReplies(roomEvents: ReadonlyMap<string, TimelineEventData> | undefined, ignored: ReadonlySet<string>, redacted?: ReadonlySet<string>) {
  const threads = new Map<string, LoadedThread>();
  for (const event of roomEvents?.values() ?? []) {
    const id = event.thread_root_event_id;
    if (!id || !event.is_remote || !event.remote_event_id) continue;
    let thread = threads.get(id);
    if (!thread) {
      thread = { latest: event, senders: new Map() };
      threads.set(id, thread);
    }
    if (event.timestamp >= thread.latest.timestamp) thread.latest = event;
    if (!event.is_redacted && !redacted?.has(event.remote_event_id) && readable(event.content) && !ignored.has(event.sender_id)) {
      thread.senders.set(event.sender_id, author(event, thread.senders.get(event.sender_id)));
    }
  }
  return threads;
}

type Preview = Pick<RoomThreadReply, "sender" | "timestamp" | "content"> & { eventId?: string };

function withTimelineReply(current: Preview | undefined, event?: TimelineReplyEventData, eventId?: string): Preview | undefined {
  if (!event || (current && event.timestamp < current.timestamp)) return current;
  const content = event.is_redacted ? { type: "Redacted" } as const : event.content;
  const sender = author(event, current?.sender);
  if (current && current.timestamp === event.timestamp) {
    // Only enrich the same reply. A different event can share its timestamp.
    if (sender.userId !== current.sender.userId || (eventId && current.eventId && eventId !== current.eventId)) return current;
    const keepContent = current.content.type === "Redacted"
      || (readable(current.content) && content.type !== "Redacted" && !event.is_edited);
    return { sender, timestamp: event.timestamp, eventId: eventId ?? current.eventId, content: keepContent ? current.content : content };
  }
  return { sender, timestamp: event.timestamp, eventId, content };
}

export function threadDirectoryPreview(row: RoomThreadSummary, root: TimelineEventData | undefined, loaded: LoadedThread | undefined, ignored: ReadonlySet<string>, redacted?: ReadonlySet<string>) {
  const rootSender = root ? author(root, row.rootSender) : row.rootSender;
  const rootDeleted = root?.is_redacted || root?.content.type === "Redacted" || row.content?.type === "Redacted";
  const content = rootDeleted ? { type: "Redacted" } as const
    : root && (root.is_edited || !row.content || row.content.type === "Encrypted") ? root.content : row.content;
  const bundle = root?.latest_thread_reply;
  const bundled = withTimelineReply(row.latestReply ?? undefined, bundle?.state === "Ready" ? bundle.event : undefined);
  const local = loaded?.latest;
  let latest = withTimelineReply(bundled, local, local?.remote_event_id ?? undefined);
  const timestamp = Math.max(row.latestActivity, latest?.timestamp ?? 0);
  if (latest && (latest.timestamp < timestamp || !readable(latest.content) || ignored.has(latest.sender.userId)
    || (latest.eventId && redacted?.has(latest.eventId)))) latest = undefined;

  // The server bundle identifies the original and latest authors. Loaded replies can supply other participants.
  const participants = new Map<string, RoomThreadSender>();
  if (rootSender && readable(content) && !ignored.has(rootSender.userId)) participants.set(rootSender.userId, rootSender);
  if (latest) participants.set(latest.sender.userId, latest.sender);
  for (const sender of loaded?.senders.values() ?? []) {
    if (participants.size >= 3) break;
    if (!participants.has(sender.userId)) participants.set(sender.userId, sender);
  }
  return { content: rootSender && ignored.has(rootSender.userId) ? null : content, latest, participants: [...participants.values()], timestamp };
}
