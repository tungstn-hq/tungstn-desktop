import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { MessageErrorBoundary } from "@/components/message-error-boundary";
import { RoomSidePanelHeader } from "./room-side-panel-header";
import { RoomEventCard } from "./room-event-card";
import { Button } from "@/components/ui/button";
import { sidebarItemStackClassName } from "@/components/ui/sidebar-item-styles";
import { cn } from "@/lib/utils";
import { StatusPanel } from "@/components/ui/status-panel";
import { formatTimelineTimestamp } from "../../model/timeline-format";
import { RichTextPreview } from "../../renderers/text/rich-text-preview";
import { getTimelineMessageContentPreview } from "../messages/message-actions";
import type { PinPreview } from "./hooks/use-room-pins";
import { RoomPinAction, useRoomPinsContext } from "./room-pin-actions";

interface Props {
  clientId: string;
  roomId: string;
  hidden: boolean;
  listRef?: RefObject<HTMLOListElement | null>;
  restoreScroll?: number;
  onSelect?: (id: string) => void;
  onOpen: (eventId: string, trigger: HTMLButtonElement) => void;
  onClose: () => void;
}

function PinRow({ id, preview, clientId, onOpen }: {
  id: string; preview: PinPreview; clientId: string; onOpen: Props["onOpen"];
}) {
  const { t } = useTranslation();
  const row = typeof preview === "object" ? preview : null;
  const readable = row && row.content.type !== "Encrypted";
  let label: string | undefined;
  if (preview === "loading") {
    label = t("timeline.pins.loadingMessage", { defaultValue: "Loading message…" });
  } else if (preview === "deleted") {
    label = t("timeline.message.deleted", { defaultValue: "Message deleted" });
  } else if (preview === "unavailable") {
    label = t("timeline.pins.unavailable", { defaultValue: "Message unavailable" });
  } else if (preview.content.type === "Encrypted") {
    label = t("timeline.message.encrypted.title", { defaultValue: "Encrypted message unavailable" });
  }
  return <RoomEventCard clientId={clientId} data-pin-event-id={id}
    title={readable ? <RichTextPreview body={getTimelineMessageContentPreview(row.content)} /> : label}
    sender={readable ? { userId: row.sender_id, name: row.sender_name, avatarUrl: row.sender_avatar_url } : undefined}
    time={readable && <time dateTime={new Date(row.timestamp).toISOString()}>{formatTimelineTimestamp(row.timestamp)}</time>}
    aria-disabled={!readable || undefined} onClick={e => { if (readable) onOpen(id, e.currentTarget); }} />;
}

export function RoomPinsPanel({ clientId, roomId, hidden, onOpen, onClose, listRef, restoreScroll, onSelect }: Props) {
  const { t } = useTranslation();
  const { state, retry, canEdit } = useRoomPinsContext()!;
  const close = useRef<HTMLButtonElement>(null);
  const ownList = useRef<HTMLOListElement>(null);
  const list = listRef ?? ownList;
  const savedScroll = useRef(restoreScroll);
  useLayoutEffect(() => {
    if (!list.current || savedScroll.current === undefined || hidden) return;
    // Preview rows gain their sender and timestamp as the bounded fetch queue
    // drains. An early scrollTop write alone is clamped to the shorter list.
    list.current.scrollTop = savedScroll.current;
    if (state.ids?.every(id => state.previews.has(id) && state.previews.get(id) !== "loading") || state.failed) {
      savedScroll.current = undefined;
    }
  }, [hidden, list, state.ids, state.previews, state.failed]);
  const focused = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { close.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    if (!hidden && focused.current && document.activeElement === document.body) {
      (focused.current.isConnected ? focused.current : close.current)?.focus({ preventScroll: true });
    }
  }, [state.ids, hidden, canEdit]);
  const title = t("timeline.pins.title", { defaultValue: "Pinned messages" });
  const canRetry = state.failed || Array.from(state.previews.values()).some(p =>
    p === "unavailable" || (typeof p === "object" && p.content.type === "Encrypted"));
  const occurrences = new Map<string, number>();
  return <aside aria-label={title} data-room-pins={roomId} data-pin-client={clientId} aria-busy={!state.ids && !state.failed} hidden={hidden}
    className={hidden ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col"}
    onWheelCapture={() => { savedScroll.current = undefined; }}
    onPointerDownCapture={() => { savedScroll.current = undefined; }}
    onKeyDown={e => { savedScroll.current = undefined; if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); } }}
    onFocusCapture={e => {
      focused.current = e.target.closest<HTMLButtonElement>("[data-pin-event-id], [data-pin-action]");
      const selected = focused.current?.dataset.pinEventId;
      if (selected) onSelect?.(selected);
    }}
    onBlurCapture={e => { if (e.relatedTarget) focused.current = null; }}>
    <RoomSidePanelHeader title={title} closeRef={close} onClose={onClose}
      closeLabel={t("timeline.pins.close", { defaultValue: "Close pinned messages" })} pins>
      {canRetry && <Button size="sm" variant="outline" onClick={retry}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>}
    </RoomSidePanelHeader>
    {state.failed && <StatusPanel layout="banner" variant="warning" role="alert">{t("timeline.pins.failed", { defaultValue: "Could not load pinned messages." })}</StatusPanel>}
    {state.writeFailed && <StatusPanel layout="banner" variant="warning" role="alert">{t("timeline.pins.writeFailed", { defaultValue: "Could not update pinned messages. Check your permissions and try again." })}</StatusPanel>}
    {!state.failed && !state.ids && <StatusPanel layout="banner" role="status">{t("timeline.pins.loading", { defaultValue: "Loading pinned messages…" })}</StatusPanel>}
    {!state.failed && state.ids?.length === 0 && <StatusPanel layout="banner" role="status">{t("timeline.pins.empty", { defaultValue: "No pinned messages." })}</StatusPanel>}
    <ol ref={list} className={cn("min-h-0 flex-1 overflow-y-auto p-2", sidebarItemStackClassName)}>{state.ids?.map(id => {
      const occurrence = occurrences.get(id) ?? 0;
      occurrences.set(id, occurrence + 1);
      const preview = state.previews.get(id) ?? "loading";
      return <li key={JSON.stringify([id, occurrence])} className="flex items-center gap-1">
        <MessageErrorBoundary content={preview}><PinRow id={id} clientId={clientId} preview={preview} onOpen={onOpen} /></MessageErrorBoundary>
        <RoomPinAction eventId={id} /></li>;
    })}</ol>
  </aside>;
}
