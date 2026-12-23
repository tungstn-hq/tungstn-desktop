import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { RoomSidePanelHeader } from "./room-side-panel-header";
import { Avatar, AvatarGroup } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { sidebarItemStackClassName } from "@/components/ui/sidebar-item-styles";
import { RoomEventCard } from "./room-event-card";
import { StatusPanel } from "@/components/ui/status-panel";
import type { RoomThreadSummary, TimelineEventData } from "@/core/types";
import { getTimelineMessageContentPreview } from "../messages/message-actions";
import { ThreadReplyAge } from "../messages/thread-card";
import { indexThreadReplies, threadDirectoryPreview } from "./thread-directory-preview";
import { useRoomThreads, type RoomThreadsController } from "./hooks/use-room-threads";
import { cn } from "@/lib/utils";

const noIgnoredUsers: ReadonlySet<string> = new Set();

interface Props {
  clientId: string;
  roomId: string;
  hidden: boolean;
  roomEvents?: ReadonlyMap<string, TimelineEventData>;
  ignoredUserIds?: ReadonlySet<string>;
  ownUserId?: string | null;
  threads?: RoomThreadsController;
  onOpen: (rootId: string, trigger: HTMLElement) => void;
  onClose: () => void;
}

function ThreadRow({ clientId, row, preview, onOpen }: {
  clientId: string;
  row: RoomThreadSummary;
  preview: ReturnType<typeof threadDirectoryPreview>;
  onOpen: Props["onOpen"];
}) {
  const { t } = useTranslation();
  const { content, latest, participants, timestamp } = preview;
  let title: string;
  if (content?.type === "Redacted") {
    title = t("timeline.message.deleted", { defaultValue: "Message deleted" });
  } else if (content?.type === "Encrypted") {
    title = t("timeline.message.encrypted.title", { defaultValue: "Encrypted message unavailable" });
  } else {
    title = content ? getTimelineMessageContentPreview(content)
      : t("timeline.threads.unavailableRoot", { defaultValue: "Thread {{id}}", id: row.rootId });
  }

  const names = participants.map(sender => sender.name).join(", ");
  const isUnread = Boolean(row.hasUnread);
  const isMention = isUnread && Boolean(row.hasMention);
  const unreadLabel = isMention
    ? t("timeline.threads.unreadMentionStatus", { defaultValue: "Unread thread with mentions" })
    : t("timeline.threads.unreadStatus", { defaultValue: "Unread thread" });
  const unreadDotColor = isMention ? "bg-destructive" : "bg-primary";
  const mentionAttr = isMention ? "true" : undefined;
  const unreadDot = isUnread ? (
    <span
      aria-hidden="true"
      data-thread-row-unread-dot=""
      data-mention={mentionAttr}
      className={cn("size-2 shrink-0 rounded-full", unreadDotColor)}
    />
  ) : undefined;
  return <li><RoomEventCard clientId={clientId} title={title} unread={isUnread} sender={latest?.sender}
      data-thread-list-root={row.rootId}
      data-thread-unread={isUnread ? "true" : undefined}
      data-thread-mention={isMention ? "true" : undefined}
      titlePrefix={unreadDot}
      excerpt={latest ? getTimelineMessageContentPreview(latest.content) : t("timeline.thread.previewUnavailable", { defaultValue: "Latest reply unavailable" })}
      time={timestamp > 0 && <ThreadReplyAge timestamp={timestamp} />} onClick={event => onOpen(row.rootId, event.currentTarget)}>
      {isUnread && <span className="sr-only">{unreadLabel}</span>}
      {participants.length > 0 && <AvatarGroup role="img" aria-label={names} title={names} className="shrink-0 -space-x-1.5">
        {participants.map(sender => <Avatar key={sender.userId} userId={sender.userId} clientId={clientId} size="sm"
          src={sender.avatarUrl} alt="" fallback={sender.name} />)}
      </AvatarGroup>}
  </RoomEventCard></li>;
}

export function RoomThreadsPanel({
  clientId,
  roomId,
  hidden,
  roomEvents,
  ignoredUserIds = noIgnoredUsers,
  ownUserId = null,
  threads,
  onOpen,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const ownedThreads = useRoomThreads(clientId, roomId, roomEvents, {
    enabled: !threads,
    ignoredUserIds,
    ownUserId,
  });
  const { state, load } = threads ?? ownedThreads;
  const loadedThreads = useMemo(() => indexThreadReplies(roomEvents, ignoredUserIds, state.redactedIds),
    [roomEvents, ignoredUserIds, state.redactedIds]);
  const close = useRef<HTMLButtonElement>(null);
  const focusedRow = useRef<HTMLElement | null>(null);
  useEffect(() => { close.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    // A DOM move can drop focus to the document even though React retained the keyed row.
    if (!hidden && document.activeElement === document.body && focusedRow.current?.isConnected) {
      focusedRow.current.focus({ preventScroll: true });
    }
  }, [state.rows, hidden]);

  const title = state.source === "loaded"
    ? t("timeline.threads.loadedTitle", { defaultValue: "Threads in loaded history" })
    : t("timeline.threads.title", { defaultValue: "Threads" });
  return <aside aria-label={title} hidden={hidden} className={hidden ? "hidden" :
    "flex min-h-0 min-w-0 flex-1 flex-col"}
    onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
    }}
    onFocusCapture={event => { focusedRow.current = event.target.closest("[data-thread-list-root]"); }}
    onBlurCapture={event => { if (event.relatedTarget) focusedRow.current = null; }}>
    <RoomSidePanelHeader title={title} closeRef={close} onClose={onClose}
      closeLabel={t("timeline.threads.close", { defaultValue: "Close threads" })} />
    {state.source === "loaded" && <StatusPanel layout="banner" action={<Button variant="outline" size="xs" disabled={state.busy}
      onClick={() => load("first")}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>}>
      {t("timeline.threads.partial", { defaultValue: "Showing threads found in up to 200 recently loaded room events. Older threads may be missing." })}
    </StatusPanel>}
    {state.failed && <StatusPanel layout="banner" variant="warning" role="alert" action={<Button size="xs" variant="outline"
      onClick={() => load(state.failed!)}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>}>
      {t("timeline.threads.failed", { defaultValue: "Could not load threads." })}
    </StatusPanel>}
    {state.busy && !state.rows.length && <StatusPanel layout="banner">{t("timeline.threads.loading", { defaultValue: "Loading threads…" })}</StatusPanel>}
    {!state.busy && !state.failed && state.next === null && !state.rows.length && <StatusPanel layout="banner">{state.source === "loaded"
      ? t("timeline.threads.emptyLoaded", { defaultValue: "No threads found in loaded history." })
      : t("timeline.threads.empty", { defaultValue: "No threads found." })}</StatusPanel>}
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      <ul className={sidebarItemStackClassName}>
        {state.rows.map(row => <ThreadRow key={row.rootId} row={row} clientId={clientId} onOpen={onOpen}
          preview={threadDirectoryPreview(row, roomEvents?.get(row.rootId), loadedThreads.get(row.rootId), ignoredUserIds, state.redactedIds)} />)}
      </ul>
      {state.next !== null && !state.failed && <Button className="mt-2 w-full" variant="outline" size="sm"
        disabled={state.busy} onClick={() => load("more")}>{t("timeline.threads.more", { defaultValue: "Load more threads" })}</Button>}
    </div>
  </aside>;
}
