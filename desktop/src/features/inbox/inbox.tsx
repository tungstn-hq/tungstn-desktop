import { useDraftStore } from "@/features/timeline";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Inbox as InboxIcon, Plus, Search } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { NotificationBadge } from "@/components/ui/notification-badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { StatusPanel } from "@/components/ui/status-panel";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useNotificationStore } from "@/stores/notification-store";
import { roomListLoaded, useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { useShellStore } from "@/features/shell";
import { directRoomPartnerKey, useDirectRoomPartners } from "@/features/direct-messages";
import { openConversation, openFocusedEvent, useNavigationStore } from "@/features/navigation";
import { inboxRowKey, inboxRows, type InboxFilter, type InboxRow } from "./inbox-model";
import { InboxItem } from "./inbox-item";
import { useInboxMentionCount } from "./use-inbox-mention-count";
import { mentionPreviewKey, useInboxMentionPreviews } from "./use-inbox-mention-previews";
import { MessageErrorBoundary } from "@/components/message-error-boundary";

const EMPTY_DRAFT_IDS: string[] = [];

const savedViews = new Map<string, { filter: InboxFilter; muted: boolean; scroll: number; rowLimit: number }>();

export function Inbox({ onJoinClick }: { onJoinClick: () => void }) {
  const { t } = useTranslation();
  const clientId = useClientStore((state) => state.activeClientId) ?? "";
  const myUserId = useClientStore((state) => state.myProfile?.user_id);
  const draftRoomIds = useDraftStore((state) => state.roomIds[clientId] ?? EMPTY_DRAFT_IDS);
  const [rowLimit, setRowLimit] = useState(savedViews.get(clientId)?.rowLimit ?? 100);
  const rooms = useRoomStore((state) => state.rooms);
  const error = useRoomStore((state) => state.error);
  const loading = useRoomStore((state) => state.isLoading);
  const roomsReady = useRoomStore((state) => state.hasInitialized);
  const fetchRooms = useRoomStore((state) => state.fetchRooms);
  const spaces = useSpaceStore((state) => state.spaces);
  const filters = useSpaceStore((state) => state.roomFilters);
  const unread = useNotificationStore((state) => state.roomUnread);
  const mentions = useNotificationStore((state) => state.mentions);
  const notificationsReady = useNotificationStore((state) => state.hasInitialized);
  const notificationError = useNotificationStore((state) => state.error);
  const status = useClientSyncStatusStore((state) => state.statuses[clientId]);
  const pending = useNavigationStore((state) => state.pending);
  const notice = useNavigationStore((state) => state.notice);
  const mentionCount = useInboxMentionCount();
  const [filter, setFilter] = useState<InboxFilter>(savedViews.get(clientId)?.filter ?? "unread");
  const [muted, setMuted] = useState(savedViews.get(clientId)?.muted ?? false);
  const [earlierState, setEarlierState] = useState<{ clientId: string; open: boolean }>({
    clientId,
    open: false,
  });
  const showEarlier = earlierState.clientId === clientId && earlierState.open;
  const [frozenOrder, setFrozenOrder] = useState<string[] | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLButtonElement>(null);
  const focusedRow = useRef<{ key: string; section: "standard" | "unread" | "earlier" } | null>(null);
  const rows = useMemo(() => inboxRows({ clientId, rooms, spaces, filters, unread, mentions, filter, includeMuted: muted, draftRoomIds }),
    [clientId, draftRoomIds, filter, filters, mentions, muted, rooms, spaces, unread]);
  const displayed = useMemo(() => {
    if (!frozenOrder) return rows;
    const order = new Map(frozenOrder.map((id, index) => [id, index]));
    return [...rows].sort((a, b) => (order.get(inboxRowKey(a)) ?? Infinity) - (order.get(inboxRowKey(b)) ?? Infinity));
  }, [frozenOrder, rows]);
  const unreadMentionRows = useMemo(
    () => (filter === "mentions" ? displayed.filter((row) => !row.mentionRead) : []),
    [displayed, filter],
  );
  const earlierMentionRows = useMemo(
    () => (filter === "mentions" ? displayed.filter((row) => row.mentionRead === true) : []),
    [displayed, filter],
  );
  const visibleRows = useMemo(
    () => (filter === "mentions" ? [] : displayed.slice(0, rowLimit)),
    [displayed, filter, rowLimit],
  );
  const visibleUnreadMentionRows = useMemo(
    () => unreadMentionRows.slice(0, rowLimit),
    [rowLimit, unreadMentionRows],
  );
  const visibleEarlierMentionRows = useMemo(
    () => (showEarlier ? earlierMentionRows.slice(0, rowLimit) : []),
    [earlierMentionRows, rowLimit, showEarlier],
  );
  const previewTargetRows = useMemo(
    () => (filter === "mentions" ? [...visibleUnreadMentionRows, ...visibleEarlierMentionRows] : []),
    [filter, visibleEarlierMentionRows, visibleUnreadMentionRows],
  );
  const oneOnOneDirectRooms = useMemo(() => {
    const activeRows = filter === "mentions" ? previewTargetRows : visibleRows;
    const seen = new Set<string>();
    const result: InboxRow["room"][] = [];
    for (const row of activeRows) {
      if (!row.room.is_direct || row.room.member_count !== 2) continue;
      const key = directRoomPartnerKey(row.room);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(row.room);
    }
    return result;
  }, [filter, previewTargetRows, visibleRows]);
  const directPartnersByRoomKey = useDirectRoomPartners(oneOnOneDirectRooms, myUserId);
  const mentionPreviews = useInboxMentionPreviews(clientId, previewTargetRows, filter === "mentions");
  const invitations = rooms.filter((room) => room.client_id === clientId && room.membership === "Invited").length;
  const ready = roomsReady && roomListLoaded(status) && notificationsReady && !notificationError && !error && status?.lifecycle !== "Error" && status?.lifecycle !== "Offline" && status?.lifecycle !== "Terminated";
  const hasConversations = rooms.some((room) => room.client_id === clientId && room.membership === "Joined");
  const options: { id: InboxFilter; label: string }[] = [
    { id: "unread", label: t("inbox.filters.unread", { defaultValue: "Unread" }) },
    { id: "mentions", label: t("inbox.filters.mentions", { defaultValue: "Mentions" }) },
    { id: "direct", label: t("inbox.filters.direct", { defaultValue: "Direct messages" }) },
    { id: "invitations", label: t("inbox.filters.invitations", { defaultValue: "Invitations ({{count}})", count: invitations }) },
    { id: "drafts", label: t("inbox.filters.drafts", { defaultValue: "Drafts" }) },
  ];
  useLayoutEffect(() => {
    setEarlierState((current) => (
      current.clientId === clientId && !current.open
        ? current
        : { clientId, open: false }
    ));
    const node = containerRef.current;
    if (node) node.scrollTop = savedViews.get(clientId)?.scroll ?? 0;
  }, [clientId]);
  useLayoutEffect(() => {
    const focused = focusedRow.current;
    if (!focused) return;
    let activeList = visibleRows;
    if (filter === "mentions") {
      activeList = focused.section === "earlier" ? visibleEarlierMentionRows : visibleUnreadMentionRows;
    }
    const stillInSection =
      (filter === "mentions" ? focused.section !== "standard" : focused.section === "standard")
      && activeList.some((row) => inboxRowKey(row) === focused.key);
    if (!stillInSection) {
      filterRef.current?.focus();
      focusedRow.current = null;
    }
  }, [filter, visibleEarlierMentionRows, visibleRows, visibleUnreadMentionRows]);
  const remember = (nextFilter: InboxFilter, nextMuted: boolean, nextLimit = rowLimit) => {
    savedViews.set(clientId, { filter: nextFilter, muted: nextMuted, scroll: containerRef.current?.scrollTop ?? 0, rowLimit: nextLimit });
  };
  const showMore = () => {
    setRowLimit(rowLimit + 100);
    remember(filter, muted, rowLimit + 100);
  };
  const toggleEarlier = () => {
    setEarlierState((current) => ({
      clientId,
      open: !(current.clientId === clientId && current.open),
    }));
  };
  const retry = () => {
    if (pending) useNavigationStore.getState().request(pending.destination, pending.eventId);
    void fetchRooms(clientId);
    void useSpaceStore.getState().fetchSpaces(clientId);
    void useNotificationStore.getState().hydrate(clientId);
    void useClientSyncStatusStore.getState().loadClientSyncStatus(clientId);
  };
  let emptyMessage: string = t("inbox.noMatches", { defaultValue: "No conversations match this filter." });
  if (!ready || loading) emptyMessage = t("inbox.loading", { defaultValue: "Waiting for conversations…" });
  else if (!hasConversations) emptyMessage = t("inbox.noConversations", { defaultValue: "No conversations yet. Review invitations, start a new message, or join a room." });
  else if (filter === "unread") emptyMessage = t("inbox.caughtUp", { defaultValue: "You're caught up." });

  let mentionsEmptyMessage = emptyMessage;
  if (ready && !loading && hasConversations) {
    mentionsEmptyMessage = t("inbox.noUnreadMentions", { defaultValue: "No unread mentions." });
  }
  const mentionsEmptyClassName = earlierMentionRows.length > 0
    ? "px-4 py-8 text-center text-sm text-muted-foreground"
    : "px-4 py-12 text-center text-sm text-muted-foreground";

  const renderRow = (row: InboxRow, section: "standard" | "unread" | "earlier") => {
    const mentionPreview = row.mention
      ? mentionPreviews.get(mentionPreviewKey(row.mention.clientId, row.mention.roomId, row.mention.eventId))
      : undefined;
    return (
      <MessageErrorBoundary key={inboxRowKey(row)} content={mentionPreview ?? row.room}>
        <InboxItem
          row={row}
          directPartner={directPartnersByRoomKey[directRoomPartnerKey(row.room)] ?? null}
          mentionPreview={mentionPreview}
          onFocus={() => { focusedRow.current = { key: inboxRowKey(row), section }; }}
          onOpen={(trigger) => {
            if (row.mention) openFocusedEvent(clientId, row.room.room_id, row.mention.eventId, trigger);
            else openConversation(clientId, row.room.room_id);
          }}
        />
      </MessageErrorBoundary>
    );
  };
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-1 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 px-2">
          <InboxIcon className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h1 className="truncate text-base font-semibold text-foreground">{t("inbox.title", { defaultValue: "Inbox" })}</h1>
        </div>
        <SimpleTooltip content={t("inbox.find", { defaultValue: "Find a conversation" })} side="bottom">
          <Button variant="ghost" size="icon-md" className="shrink-0 text-muted-foreground" aria-label={t("inbox.find", { defaultValue: "Find a conversation" })} onClick={() => useShellStore.getState().toggleCommandPalette()}><Search className="h-5 w-5" /></Button>
        </SimpleTooltip>
        <SimpleTooltip content={t("roomList.sidebar.joinOrCreate", { defaultValue: "Join or Create" })} side="bottom">
          <Button variant="ghost" size="icon-md" className="shrink-0 text-muted-foreground" aria-label={t("roomList.sidebar.joinOrCreate", { defaultValue: "Join or Create" })} onClick={onJoinClick}><Plus className="h-5 w-5" /></Button>
        </SimpleTooltip>
      </header>
      {pending && (
        <StatusPanel
          layout="banner"
          action={(
            <>
              <Button size="xs" variant="outline" onClick={retry}>
                {t("common.actions.retry", { defaultValue: "Retry" })}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => useNavigationStore.getState().showInbox()}
              >
                {t("inbox.stay", { defaultValue: "Stay in Inbox" })}
              </Button>
            </>
          )}
        >
          {t("inbox.restorePending", { defaultValue: "Waiting for your previous conversation. You can browse while it reconnects." })}
        </StatusPanel>
      )}
      {notice === "unavailable" && (
        <StatusPanel layout="banner" variant="warning">
          {t("inbox.unavailable", { defaultValue: "That conversation is no longer available." })}
        </StatusPanel>
      )}
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <div
          role="group"
          aria-label={t("inbox.filters.label", { defaultValue: "Inbox filters" })}
          className="inline-flex flex-wrap items-center gap-1 rounded-xl bg-muted/60 p-1"
        >
          {options.map((option, index) => (
            <Button
              key={option.id}
              ref={index === 0 ? filterRef : undefined}
              type="button"
              size="sm"
              variant={filter === option.id ? "secondary" : "ghost"}
              data-inbox-filter={option.id}
              aria-pressed={filter === option.id}
              className={cn(
                "h-7 gap-1.5 rounded-lg px-3 text-xs",
                filter === option.id && "ring-1 ring-border",
              )}
              onClick={() => { setFilter(option.id); setFrozenOrder(null); remember(option.id, muted); }}
            >
              {option.label}
              {option.id === "mentions" && mentionCount > 0 && (
                <NotificationBadge count={mentionCount} size="sm" aria-hidden="true" />
              )}
            </Button>
          ))}
        </div>
        <Label className="ml-auto flex items-center gap-2 text-xs"><Checkbox checked={muted} onCheckedChange={(value) => { setMuted(value === true); remember(filter, value === true); }} />
          {t("inbox.includeMuted", { defaultValue: "Include muted" })}
        </Label>
      </div>
      {(error || notificationError || status?.lifecycle === "Offline" || status?.lifecycle === "Error" || status?.lifecycle === "Terminated") && (
        <div className="px-3 pb-2">
          <StatusPanel
            variant="warning"
            action={(
              <Button size="xs" variant="outline" onClick={retry}>
                {t("common.actions.retry", { defaultValue: "Retry" })}
              </Button>
            )}
          >
            {t("inbox.connection", { defaultValue: "Unable to refresh. Showing available conversations." })}
          </StatusPanel>
        </div>
      )}
      <ScrollArea ref={containerRef} className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-3 pb-4" onScroll={() => remember(filter, muted)}
        onFocus={() => setFrozenOrder((current) => current ?? rows.map(inboxRowKey))}
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) { setFrozenOrder(null); focusedRow.current = null; } }}>
        {filter === "mentions" ? (
          <>
            {visibleUnreadMentionRows.map((row) => renderRow(row, "unread"))}
            {unreadMentionRows.length > rowLimit && (
              <Button variant="ghost" onClick={showMore}>
                {t("inbox.showMore", { defaultValue: "Show more conversations" })}
              </Button>
            )}
            {unreadMentionRows.length === 0 && (
              <p role="status" className={mentionsEmptyClassName}>
                {mentionsEmptyMessage}
              </p>
            )}
            {earlierMentionRows.length > 0 && (
              <div className="mt-3 border-t border-border/60 pt-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={showEarlier}
                  data-inbox-earlier-toggle=""
                  className="h-8 gap-1.5 px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
                  onFocus={() => { focusedRow.current = null; }}
                  onClick={toggleEarlier}
                >
                  <ChevronRight
                    className={cn("h-4 w-4 transition-transform", showEarlier && "rotate-90")}
                    aria-hidden="true"
                  />
                  <span>
                    {t("inbox.earlierMentions", {
                      defaultValue: "Earlier ({{count}})",
                      count: earlierMentionRows.length,
                    })}
                  </span>
                </Button>
                {showEarlier && (
                  <div className="mt-1">
                    {visibleEarlierMentionRows.map((row) => renderRow(row, "earlier"))}
                    {earlierMentionRows.length > rowLimit && (
                      <Button variant="ghost" onClick={showMore}>
                        {t("inbox.showMore", { defaultValue: "Show more conversations" })}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {visibleRows.map((row) => renderRow(row, "standard"))}
            {displayed.length > rowLimit && (
              <Button variant="ghost" onClick={showMore}>
                {t("inbox.showMore", { defaultValue: "Show more conversations" })}
              </Button>
            )}
            {rows.length === 0 && (
              <p role="status" className="px-4 py-12 text-center text-sm text-muted-foreground">
                {emptyMessage}
              </p>
            )}
          </>
        )}
      </ScrollArea>
    </section>
  );
}
