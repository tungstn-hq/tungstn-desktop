import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { finishEventPlacement } from "@/features/navigation";
import { applyThreadReplyAction } from "@/core/bridge/rooms";
import { buildSendSafeCustomEmojiMap } from "../../model/composer-mentions";
import { useTimelineMessageEditing } from "./hooks/use-timeline-message-editing";
import { RoomSidePanelHeader } from "./room-side-panel-header";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import type { Permissions, ReactionExtraMetadata, ThreadReplyAction, TimelineEventData, TimelineItemData } from "@/core/types";
import { eventItems, timelineItemId } from "../../model/timeline-normalize";
import { loadThreadRoot, openThread, pageThread, type ThreadReader } from "../../state/thread-reader";
import { createCappedTimelineWindowState, TIMELINE_WINDOW } from "../../state/timeline-window-controller";
import { itemMatchesScrollToken } from "../../state/timeline-window-model";
import type { ComposerEditorHandle } from "../composer/composer-editor-handle";
import type { ComposerHandle } from "../composer/composer";
import type { GifSearchResult } from "../composer/gif-picker";
import { useTimelineFileDrop } from "./hooks/use-timeline-file-drop";
import { TimelineFileDropOverlay } from "./timeline-file-drop-overlay";
import { ThreadComposer } from "../composer/thread-composer";
import type { ComposerAccess, RoomReplacementAction } from "../composer/composer-access";
import { selectThreadDraftReply } from "../../state/draft-store";
import { TimelinePanel, type TimelinePanelHandle, type TimelinePanelProps } from "../messages/timeline-panel";
import { useTimelineReadReceipts } from "./hooks/use-timeline-read-receipts";
import { useTimelineEventMap } from "./hooks/use-timeline-event-map";
import { useWindowActive } from "@/hooks/use-window-active";

const noop = () => {};
const resolved = async () => {};
type DisplayProps = Pick<TimelinePanelProps, "autoLoadRemoteGifLinks" | "autoplayGifs" | "collapseImagesByDefault" | "emojiEntries" |
  "emoticonMap" | "ignoredUserIds" | "isDirectRoom" | "previewMedia" | "previewUrls" | "showReadReceipts" | "showStateEvents" | "tagByUserId">;

export function ThreadPane({ reader, root, entry, permissions = null, composerAccess = "checking", replacementAction, ownUserId = null, composing = false, onClose, onFocus, composerEmoticons, customGifResults, readEnabled = false, publicReadReceipt = false, takeOpenRead, ...display }: DisplayProps & {
  reader: ThreadReader;
  composing?: boolean;
  composerEmoticons?: ReadonlyMap<string, string>;
  customGifResults?: GifSearchResult[];
  readEnabled?: boolean;
  publicReadReceipt?: boolean;
  takeOpenRead?: (target: ThreadReader["target"]) => boolean;
  permissions?: Permissions | null;
  composerAccess?: ComposerAccess;
  replacementAction?: RoomReplacementAction;
  ownUserId?: string | null;
  root?: TimelineEventData;
  entry?: TimelineEventData;
  onClose: () => void;
  onFocus: () => void;
}) {
  const { t } = useTranslation();
  const isWindowFocused = useWindowActive();
  const input = useRef<ComposerEditorHandle>(null);
  const files = useRef<ComposerHandle>(null);
  const aside = useRef<HTMLElement>(null);
  const acceptsDrop = useCallback((element: EventTarget | null) => element instanceof Node && Boolean(aside.current?.contains(element)), []);
  const dropFiles = useCallback((dropped: File[]) => files.current?.addAttachmentFiles(dropped), []);
  const fileDragActive = useTimelineFileDrop({ enabled: composerAccess === "writable", acceptsTarget: acceptsDrop, onFilesDropped: dropFiles });
  const closeButton = useRef<HTMLButtonElement>(null);
  const { target, generation } = reader;
  const rootId = target.scope.root_event_id;
  const panel = useRef<TimelinePanelHandle>(null);
  const historyPosition = target.resumePosition?.mode === "history" ? target.resumePosition : null;
  const [saved, setSaved] = useState(historyPosition);
  const [anchor, setAnchor] = useState(target.focusEventId ?? saved?.eventId);
  const [focusPending, setFocusPending] = useState(Boolean(target.focusEventId && !historyPosition));
  const [focusUnavailable, setFocusUnavailable] = useState(false);
  const [placementFailed, setPlacementFailed] = useState(false);
  const [readingWhileLoading, setReadingWhileLoading] = useState(false);
  const [renderRevision, setRenderRevision] = useState(0);
  const rendered = useCallback(() => setRenderRevision((value) => value + 1), []);
  useLayoutEffect(() => {
    (composing && input.current ? input.current : closeButton.current)?.focus({ preventScroll: true });
  }, [target, composing]);

  const streamRoot = reader.items.find((item) => item.type === "Event" && item.event.remote_event_id === rootId);
  const streamedEntry = entry && reader.items.some((item) => item.type === "Event"
    && item.event.remote_event_id === entry.remote_event_id);
  const entrySeen = useRef(false);
  useLayoutEffect(() => { if (streamedEntry) entrySeen.current = true; }, [streamedEntry]);
  const lookup = reader.root;
  const resolvedRoot = lookup?.state === "ready" || lookup?.state === "loading" ? lookup.event : undefined;
  const context = generation === undefined ? undefined : root ?? resolvedRoot;
  const deleted = reader.root?.state === "redacted" || context?.is_redacted || (streamRoot?.type === "Event" && streamRoot.event.is_redacted);
  const items = useMemo((): TimelineItemData[] => {
    const rows = reader.items.flatMap((item): TimelineItemData[] => {
      if (item.type !== "Event" || item.event.remote_event_id !== rootId) return [item];
      if (deleted && !item.event.is_redacted) return [];
      return [{ type: "Event", event: { ...item.event, timeline_item_id: rootId } }];
    });
    if (!streamRoot && !deleted && context) rows.unshift({ type: "Event", event: { ...context, timeline_item_id: rootId } });
    if (entry?.thread_root_event_id === rootId && !reader.hitStart && !streamedEntry && !entrySeen.current) {
      const next = rows.findIndex((item) => item.type === "Event" && item.event.timestamp > entry.timestamp);
      rows.splice(next < 0 ? rows.length : next, 0, { type: "Event", event: entry });
    }
    // Resolve quotes of the original from this pane's event map. The room entry
    // can carry an older embedded copy across denial, key recovery, or deletion.
    return rows.map((item) => item.type === "Event" && item.event.reply_to_event_id === rootId
      && item.event.reply_details?.state === "Ready"
      ? { type: "Event", event: { ...item.event, reply_details: null } }
      : item);
  }, [reader.items, reader.hitStart, streamRoot, deleted, context, rootId, entry, streamedEntry]);
  useLayoutEffect(() => {
    if (generation !== undefined && !streamRoot && !root && !reader.root) void loadThreadRoot(target);
  }, [generation, streamRoot, root, reader.root, target]);
  const window = useMemo(() => createCappedTimelineWindowState({ items, hitStart: reader.hitStart, hitEnd: reader.hitEnd !== false },
    { anchorToken: anchor, maxRows: TIMELINE_WINDOW.targetRows }), [anchor, items, reader.hitStart, reader.hitEnd]);
  const events = useMemo(() => eventItems(items), [items]);
  const byId = useTimelineEventMap(events);
  const confirmedThreadReadIds = useMemo(() => new Set(eventItems(reader.items).map((event) => event.remote_event_id)
    .filter((id): id is string => Boolean(id))), [reader.items]);
  const isViewingHistory = Boolean(saved || (historyPosition && reader.hitEnd === false));
  const canRead = readEnabled && generation !== undefined && !saved && !focusPending && !focusUnavailable && !reader.paging && !reader.error;
  const read = useTimelineReadReceipts({
    enabled: canRead, isWindowFocused, publicReadReceipt, clientId: target.clientId, roomId: target.roomId,
    scope: target.scope, generation, events,
  });
  const thread = useMemo(() => ({view: target, generation}), [target, generation]);
  const emoji = useMemo(() => buildSendSafeCustomEmojiMap(display.emojiEntries), [display.emojiEntries]);
  const editableReplies = useMemo(() => events.filter(event => event.remote_event_id !== rootId), [events, rootId]);
  const editing = useTimelineMessageEditing({ clientId: target.clientId, roomId: target.roomId,
    hitEnd: reader.hitEnd !== false, events: editableReplies, ownUserId, onClearReply: noop, timelinePanelRef: panel,
    sendSafeCustomEmoji: emoji, thread, canEdit: Boolean(permissions?.can_send_message && generation !== undefined) });
  const actOnReply = useCallback((id: string, action: ThreadReplyAction) => {
    if (generation === undefined) return;
    void applyThreadReplyAction(target, generation, id, action).catch(() => toast.error(action.kind === "redact"
      ? t("timeline.message.deleteFailed", { defaultValue: "Could not delete the message. Try again." })
      : t("timeline.reactions.failed", { defaultValue: "Could not update the reaction. Try again." })));
  }, [generation, t, target]);
  const toggleReaction = useCallback(
    (id: string, key: string, metadata?: ReactionExtraMetadata) =>
      actOnReply(
        id,
        metadata !== undefined
          ? { kind: "toggle_reaction", key, metadata }
          : { kind: "toggle_reaction", key },
      ),
    [actOnReply],
  );
  const redact = useCallback((id: string) => actOnReply(id, { kind: "redact" }), [actOnReply]);
  const hasStreamedReply = reader.items.some(item => item.type === "Event"
    && item.event.remote_event_id && item.event.remote_event_id !== rootId);
  // The SDK's live snapshot can contain only the cached original. Fetch the
  // first replies even when that original is taller than the scroll viewport.
  const needsFirstPage = !saved && !focusPending && !hasStreamedReply && !reader.hitStart && !reader.error;
  useLayoutEffect(() => {
    if (generation !== undefined && needsFirstPage && !reader.paging) void pageThread(target);
  }, [generation, needsFirstPage, reader, target]);

  function trackOpeningScroll() {
    const scroller = panel.current;
    if (!scroller) return;
    const visible = scroller.isAtBottom?.() ? null : scroller.getViewportAnchor?.();
    setReadingWhileLoading(Boolean(visible));
    setAnchor(visible?.eventId);
  }

  const [positionReady, setPositionReady] = useState(false);
  // Run open-read in ThreadPane's own layout effect after useTimelineReadReceipts
  // marks the new callback active; invoking it from TimelinePanel's child layout
  // effect ran before the parent effect and dropped the receipt when `canRead`
  // enabled on the same commit.
  useLayoutEffect(() => {
    if (!positionReady || generation === undefined || needsFirstPage || reader.paging || saved || focusPending) return;
    if (!canRead || historyPosition) return;
    if (takeOpenRead?.(target)) panel.current?.readVisible?.();
  }, [canRead, focusPending, generation, historyPosition, needsFirstPage, positionReady, reader.paging, saved, takeOpenRead, target]);

  const savedRowPresent = Boolean(saved && byId.has(saved.eventId));
  useLayoutEffect(() => {
    if (!saved || generation === undefined || placementFailed) return;
    const position = saved;
    if (!panel.current?.restoreViewportAnchor?.(position)) {
      if (!reader.hitStart && !reader.paging && !reader.error) void pageThread(target);
      else if (reader.hitStart && savedRowPresent && !reader.paging) setPlacementFailed(true);
      return;
    }
    setSaved(null);
  }, [reader, generation, items, saved, target, placementFailed, renderRevision, savedRowPresent]);

  useEffect(() => {
    if (!focusPending || generation === undefined || reader.error || !target.focusEventId) return;
    const found = events.find((event) => event.remote_event_id === target.focusEventId);
    if (!found || found.content.type === "Encrypted" || found.is_redacted || display.ignoredUserIds?.has(found.sender_id)) {
      setFocusUnavailable(true);
      return;
    }
    setFocusUnavailable(false);
    const frame = requestAnimationFrame(() => {
      if (panel.current?.scrollToEvent(target.focusEventId!, { smooth: false, verifyCenter: true })) setFocusPending(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [display.ignoredUserIds, events, focusPending, generation, reader.error, renderRevision, target]);

  useEffect(() => {
    if (reader.error || focusUnavailable || !focusPending) finishEventPlacement(target.navigationRevision, Boolean(reader.error || focusUnavailable));
  }, [focusPending, focusUnavailable, reader.error, target.navigationRevision]);

  function selectReply(_root: string, _trigger: HTMLElement, compose?: { reply: TimelineEventData | null }) {
    const reply = compose?.reply;
    if (!reply?.remote_event_id) return;
    void selectThreadDraftReply(target.clientId, target.roomId, rootId, reply);
    input.current?.focus({ preventScroll: true });
  }

  function close() {
    panel.current?.captureReadingPosition?.();
    onClose();
  }

  const paginationEnabled = generation !== undefined && !reader.error && !reader.paging && !saved && !focusPending && !needsFirstPage;
  async function loadPage(backwards: boolean) {
    if (!paginationEnabled) return false;
    const active = window.activeItems;
    const middle = Math.floor(active.length / 2);
    const cached = backwards ? window.beforeCache : window.afterCache;
    if (!cached.length) {
      // Keep the current slice while the SDK adds rows. Scroll input during a
      // delayed request can then choose which edge to reveal after the diff.
      if (active[middle] && !(window.hitEnd && panel.current?.isAtBottom?.())) setAnchor(timelineItemId(active[middle]));
      return pageThread(target, backwards ? "backward" : "forward");
    }
    const visible = panel.current?.getViewportAnchor?.();
    const index = visible ? active.findIndex(item => itemMatchesScrollToken(item, visible.eventId)) : -1;
    const overlap = index < 0 ? middle : backwards ? active.length - 1 - index : index;
    const shift = Math.min(Math.floor((active.length - 1) / 2), cached.length, overlap);
    if (shift <= 0) return false;
    const center = active[backwards ? middle - shift : middle + shift]!;
    setAnchor(!backwards && shift === cached.length && reader.hitEnd !== false ? undefined : timelineItemId(center));
    return true;
  }

  function useLatest() {
    if (target.resumePosition && reader.hitEnd === false) {
      void openThread({ ...target, resumePosition: null });
      return;
    }
    setSaved(null);
    setPlacementFailed(false);
    setAnchor(undefined);
    panel.current?.scrollToBottom();
  }

  const isLiveThread = generation !== undefined && !target.focusEventId && !historyPosition && !needsFirstPage && !readingWhileLoading && !reader.error;
  const initialRootPending = generation !== undefined && !streamRoot && !root && !resolvedRoot && !deleted && (!reader.root || reader.root.state === "loading");
  const initialLivePending = !target.focusEventId && !historyPosition && !saved && !focusPending && !readingWhileLoading && !reader.error && needsFirstPage;
  const threadLoadingError = Boolean(
    reader.error
    || focusUnavailable
    || (!streamRoot && !root && (reader.root?.state === "unavailable" || reader.root?.state === "failed"))
    || (saved && (placementFailed || (reader.hitStart && !savedRowPresent))),
  );

  return <aside ref={aside} aria-label={t("timeline.thread.title", { defaultValue: "Thread" })} data-thread-root-id={rootId}
    className="flex min-h-0 min-w-0 flex-1 flex-col"
    onFocusCapture={onFocus} onPointerDownCapture={onFocus} onKeyDown={(event) => {
      if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
    <RoomSidePanelHeader title={t("timeline.thread.title", { defaultValue: "Thread" })} closeRef={closeButton} onClose={close}
      closeLabel={t("timeline.thread.close", { defaultValue: "Close thread" })} />
    {(reader.error || (!streamRoot && !root && (reader.root?.state === "unavailable" || reader.root?.state === "failed"))) &&
      <StatusPanel layout="banner" variant="warning" role="alert" action={<Button size="xs" variant="outline" onClick={() => {
        if (generation === undefined) void openThread(target);
        else {
          if (!streamRoot && !root) void loadThreadRoot(target);
          if (reader.error) void pageThread(target, reader.pageDirection);
        }
      }}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>}>
        {reader.error === "unavailable" || reader.root?.state === "unavailable"
          ? t("timeline.thread.unavailable", { defaultValue: "The original message or its history is unavailable." })
          : t("timeline.thread.failed", { defaultValue: "Thread messages could not be loaded." })}
      </StatusPanel>}
    {focusUnavailable && <StatusPanel layout="banner" variant="warning" role="alert" action={<Button size="xs" variant="outline"
      onClick={() => { setFocusUnavailable(false); void openThread(target); }}>
      {t("common.actions.retry", { defaultValue: "Retry" })}
    </Button>}>
      {t("navigation.event.unavailable", { defaultValue: "This message is unavailable for this account. Retry, or choose another account." })}
    </StatusPanel>}
    {((generation === undefined && !reader.error) || (!streamRoot && reader.root?.state === "loading")) && <StatusPanel layout="banner" role="status">
      {t("timeline.thread.loading", { defaultValue: "Loading thread…" })}
    </StatusPanel>}
    {(generation !== undefined || items.length > 0) && <>
      {deleted && <StatusPanel layout="banner" role="status">
        {t("timeline.thread.rootRedacted", { defaultValue: "The original message was deleted." })}
      </StatusPanel>}
      {saved && (placementFailed || (reader.hitStart && !savedRowPresent)) && <StatusPanel layout="banner" role="status"
        action={<Button size="xs" variant="outline" onClick={useLatest}>
          {t("timeline.thread.latest", { defaultValue: "Show latest replies" })}
        </Button>}>
        {t("timeline.thread.positionUnavailable", { defaultValue: "Your saved position is unavailable." })}
      </StatusPanel>}
      {reader.hitStart && !events.some((event) => event.remote_event_id !== rootId) && <StatusPanel layout="banner" role="status">
        {t("timeline.thread.empty", { defaultValue: "No replies in this thread." })}
      </StatusPanel>}
      <TimelinePanel ref={panel} {...display} threadRootId={rootId}
        unconfirmedThreadEntryId={!streamedEntry ? entry?.remote_event_id ?? undefined : undefined}
        unconfirmedThreadRootId={!streamRoot ? rootId : undefined}
        positionBlocked={Boolean(saved && !placementFailed && (savedRowPresent || !reader.hitStart) && !reader.error)}
        suppressLoadingIndicator={threadLoadingError}
        revealBlocked={Boolean(initialRootPending && isLiveThread)}
        captureBlocked={generation === undefined || (needsFirstPage && !readingWhileLoading) || Boolean(saved) || focusPending}
        onViewportScroll={needsFirstPage && !historyPosition && !target.focusEventId ? trackOpeningScroll : undefined}
        clientId={target.clientId} roomId={target.roomId} readOnly onOpenThread={selectReply} permissions={generation === undefined ? null : permissions} canRedactOthers={Boolean(permissions?.can_redact_others)}
        isWindowFocused={isWindowFocused}
        autoReadEnabled={canRead && !isViewingHistory && window.hitEnd && !needsFirstPage}
        onReadInteraction={canRead ? read : undefined} confirmedThreadReadIds={confirmedThreadReadIds}
        events={window.activeEvents} items={window.activeItems} eventById={byId}
        viewKey={JSON.stringify([target.clientId, target.roomId, rootId, generation])}
        hitStart={window.hitStart} hitEnd={window.hitEnd} isLiveTimeline={isLiveThread}
        isViewingHistory={isViewingHistory}
        paginationEnabled={paginationEnabled}
        backPaginating={reader.paging && reader.pageDirection === "backward"}
        forwardPaginating={reader.paging && reader.pageDirection === "forward"}
        focusedEventId={null} onRenderReady={rendered} onPositionReady={setPositionReady} readMarker={null} presentationPending={initialLivePending}
        editingEventId={editing.editingEventId} editMembers={editing.editMembers} editMembersLoading={editing.editMembersLoading}
        editMentionLabelMap={editing.editMentionLabelMap} loadEditMembers={editing.loadEditMembers}
        onBeginEdit={editing.handleBeginEditPreviousMessage} onCancelEdit={editing.handleCancelMessageEdit} onSaveEdit={editing.handleSaveMessageEdit}
        onRedact={redact} onReply={noop} onToggleReaction={toggleReaction} onJumpToPresent={noop}
        fetchReplyDetails={resolved} paginateBackward={() => loadPage(true)} paginateForward={() => loadPage(false)} unpaginateAroundScrollToken={noop} />
    </>}
    <ThreadComposer target={target} generation={generation} inputRef={input} fileRef={files} emojiEntries={display.emojiEntries}
      access={composerAccess} permissions={permissions} replacementAction={replacementAction} emoticonMap={composerEmoticons} customGifResults={customGifResults}
      editingEventId={editing.editingEventId} lastEditableOwnEvent={editing.lastEditableOwnEvent}
      onBeginEditPreviousMessage={editing.handleBeginEditPreviousMessage} onFocusActiveEdit={editing.handleFocusActiveMessageEdit}
      original={deleted ? undefined : streamRoot?.type === "Event" ? streamRoot.event : context} />
    {fileDragActive && <TimelineFileDropOverlay />}
  </aside>;
}
