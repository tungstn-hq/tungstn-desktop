import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { StatusPanel } from "@/components/ui/status-panel";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { sendThreadMessage } from "@/core/bridge/rooms";
import { discardUploadGrant } from "@/core/platform/upload-files";
import type { Permissions, TimelineEventData } from "@/core/types";
import { buildComposerMessagePayload, buildSendSafeCustomEmojiMap, composerBodyMayContainMention } from "../../model/composer-rich-text/payload-builder";
import { prepareSentRemoteGifPreview } from "./gif-picker-origin-policy";
import { resolveUrlCleanupPolicy } from "../../model/url-cleanup/use-url-cleanup-policy";
import { changeDraft, draftKey, flushDraft, loadDraft, useDraftStore } from "../../state/draft-store";
import { checkSavedThreadSubmission, startBlankThreadDraft, submitThreadDraft } from "../../state/thread-draft-submission";
import type { ThreadTarget } from "../../state/thread-reader";
import type { EffectiveEmoticonEntry } from "../emoticons/room-emoticon-utils";
import { ThreadFilePreview } from "./thread-file-composer";
import { selectThreadFile, sendThreadFileItem, threadFileKey, useThreadFiles } from "../../state/thread-files";
import { ComposerInputSurface } from "./composer-input-surface";
import { ComposerAccessNotice, usePostingGuard, type ComposerAccess, type RoomReplacementAction } from "./composer-access";
import type { ComposerHandle } from "./composer";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import type { GifSearchResult } from "./gif-picker";
import { useComposerInput } from "./hooks/use-composer-input";
import { useComposerSlashExecution } from "./hooks/use-composer-slash-execution";
import { useComposerEditShortcut } from "./hooks/use-composer-edit-shortcut";
import { ComposerReplyBanner } from "./composer-reply-banner";
import { ArchivedThreadSubmissions } from "./archived-thread-submissions";
import { ComposerDraftStatus, useDraftEditor } from "./hooks/use-composer-draft";
import { defaultSlashCommands, SlashCommandComposerController, StaticSlashCommandRegistry } from "./composer-slash-commands";
import { useDelayedTrue } from "../messages/timeline-panel-presentation";

const PENDING_SUBMISSION_INDICATOR_DELAY_MS = 500;

const threadCommands = new SlashCommandComposerController(
  new StaticSlashCommandRegistry(
    defaultSlashCommands.filter(
      command => command.behavior === "composer-mode"
        || command.name === "leave"
        || command.name === "me"
        || command.name === "kick"
        || command.name === "ban",
    ),
  ),
);
const noEmoticons = new Map<string, string>();
const noGifs: GifSearchResult[] = [];

interface ThreadComposerProps {
  target: ThreadTarget;
  generation?: number;
  original?: TimelineEventData;
  inputRef: RefObject<ComposerEditorHandle | null>;
  fileRef?: RefObject<ComposerHandle | null>;
  access?: ComposerAccess;
  permissions?: Permissions | null;
  replacementAction?: RoomReplacementAction;
  emoticonMap?: ReadonlyMap<string, string>;
  customGifResults?: GifSearchResult[];
  editingEventId?: string | null;
  lastEditableOwnEvent?: TimelineEventData | null;
  onBeginEditPreviousMessage?: (event: TimelineEventData) => void;
  onFocusActiveEdit?: (eventId: string) => void;
  emojiEntries: EffectiveEmoticonEntry[];
}

export function ThreadComposer({ target, generation, original, inputRef, fileRef, access = "writable", permissions = null, replacementAction, emojiEntries,
  emoticonMap = noEmoticons, customGifResults = noGifs, editingEventId = null, lastEditableOwnEvent = null,
  onBeginEditPreviousMessage, onFocusActiveEdit }: ThreadComposerProps) {
  const { t } = useTranslation();
  const { clientId, roomId, scope } = target;
  const rootId = scope.root_event_id;
  const key = draftKey(clientId, roomId, rootId);
  const { draftEntry: entry, text, cursorPosition, setText } = useDraftEditor(clientId, roomId, rootId);
  const submission = useDraftStore((s) => s.submissions[key]);
  const file = useThreadFiles((s) => s.files[threadFileKey(target)]);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const handoff = entry?.draft.submission;
  const [pendingSendKind, setPendingSendKind] = useState<{ key: string; kind: "text" | "gif" } | null>(null);
  const pendingSubmission = submission === "pending";
  const activePendingKind = pendingSubmission && pendingSendKind?.key === key ? pendingSendKind.kind : null;
  const pendingHandoff = pendingSubmission && (Boolean(handoff) || activePendingKind !== null);
  const lockedHandoff = Boolean(handoff) && !pendingSubmission;
  const pendingTextClear = pendingHandoff && (handoff ? !handoff.gifUrl : activePendingKind === "text");
  const showPendingIndicator = useDelayedTrue(pendingSubmission, PENDING_SUBMISSION_INDICATOR_DELAY_MS);
  const [buffered, setBuffered] = useState<{ key: string; kind: "text" | "gif"; text: string; cursorPosition: number } | null>(null);
  const isAcceptedTransition = Boolean(
    buffered
    && buffered.key === key
    && !pendingHandoff
    && !handoff
    && submission !== "failed"
    && submission !== "unknown"
    && submission !== "archiveFailed"
    && (buffered.kind === "gif" || text === ""),
  );
  const activeBuffered = buffered && buffered.key === key && (pendingHandoff || isAcceptedTransition) ? buffered : null;
  const displayedText = activeBuffered ? activeBuffered.text : pendingTextClear ? "" : text;
  const displayedCursor = activeBuffered ? activeBuffered.cursorPosition : pendingTextClear ? 0 : cursorPosition;
  useLayoutEffect(() => {
    if (!buffered || (buffered.key === key && pendingHandoff)) return;
    const pending = buffered;
    setBuffered(null);
    if (pending.key === key && !handoff && submission !== "failed" && submission !== "unknown" && submission !== "archiveFailed"
      && (pending.kind === "gif" || text === "")) {
      setText(pending.text, pending.cursorPosition);
    }
  }, [buffered, handoff, key, pendingHandoff, setText, submission, text]);
  const updateText = useCallback((value: string, position?: number) => {
    if (pendingHandoff) {
      const nextCursor = position ?? value.length;
      const baseText = pendingTextClear ? "" : text;
      const baseCursor = pendingTextClear ? 0 : cursorPosition;
      const kind: "text" | "gif" = pendingTextClear ? "text" : "gif";
      setBuffered((current) => {
        const sameKey = current?.key === key ? current : null;
        if (!sameKey && value === baseText && nextCursor === baseCursor) return sameKey;
        return { key, kind, text: value, cursorPosition: nextCursor };
      });
      return;
    }
    setText(value, position);
  }, [cursorPosition, key, pendingHandoff, pendingTextClear, setText, text]);
  const posting = usePostingGuard(clientId, roomId, access === "writable", rootId);
  const readOnly = access !== "writable" || !entry?.loaded || lockedHandoff;
  const { surfaceProps, containerRef, loadMembers, changeEditor, closePickers, gifCommandState } = useComposerInput({
    clientId, roomId, text: displayedText, cursorPosition: displayedCursor, setText: updateText, editorRef: inputRef, effectiveEmojiEntries: emojiEntries,
    emoticonMap, customGifResults, commands: threadCommands, permissions, readOnly,
  });
  useEffect(() => {
    void loadDraft(clientId, roomId, rootId).then(() => checkSavedThreadSubmission(target));
    return () => { void flushDraft(clientId, roomId, rootId); };
  }, [clientId, roomId, rootId, target]);

  const threadAvailable = access === "writable" && Boolean(entry?.loaded) && generation !== undefined
    && original !== undefined && !original.is_redacted && original.content.type !== "Encrypted";
  const ready = threadAvailable && !handoff && !pendingSubmission;
  const controlsDisabled = !threadAvailable || lockedHandoff || showPendingIndicator;
  const label = t("timeline.thread.write", { defaultValue: "Write in thread" });
  const focus = () => inputRef.current?.focus({ preventScroll: true });
  const clearReply = () => changeDraft(clientId, roomId, { reply: null }, rootId);
  const uploading = file?.phase === "preparing" || file?.phase === "uploading";
  const { canEditPreviousMessage, handleEditShortcut } = useComposerEditShortcut({
    text: displayedText, pendingAttachmentCount: file ? 1 : 0, isUploadingAttachment: uploading, editingEventId, lastEditableOwnEvent,
    closePickers, onBeginEditPreviousMessage, onFocusActiveEdit, onClearReply: clearReply,
  });
  function addFiles(files: File[]) {
    if (!files.length) return;
    if (!posting.allowed || !ready) {
      files.forEach(discardUploadGrant);
      return;
    }
    if (file || files.length > 1) {
      files.forEach(discardUploadGrant);
      toast.error(t("timeline.thread.oneFile", { defaultValue: "Choose one file at a time for this thread." }));
      return;
    }
    selectThreadFile(target, files[0]!, entry?.draft.reply?.remote_event_id ?? null, t);
    closePickers();
    focus();
  }
  useImperativeHandle(fileRef, () => ({ addAttachmentFiles: addFiles }));

  async function sendText(gifUrl?: string, consumeGifCommand = false, emoteBody?: string) {
    if (!ready) return;
    const pending = { key, kind: (gifUrl && !consumeGifCommand ? "gif" : "text") as "text" | "gif" };
    setPendingSendKind(pending);
    try {
      await submitThreadDraft(target, async (draft, submissionId) => {
        const view = { clientId, roomId, scope };
        const replyId = draft.reply?.remote_event_id ?? null;
        if (gifUrl) {
          if (!posting.allowed) throw new Error("Posting unavailable");
          await sendThreadMessage(view, generation, submissionId, gifUrl, null, replyId, []);
          return;
        }
        const body = emoteBody ?? draft.text.trim();
        const members = composerBodyMayContainMention(body) ? await loadMembers() : [];
        const urlCleanupPolicy = await resolveUrlCleanupPolicy(clientId);
        const payload = buildComposerMessagePayload(body, members, buildSendSafeCustomEmojiMap(emojiEntries), { urlCleanupPolicy });
        if (!posting.allowed) throw new Error("Posting unavailable");
        if (emoteBody !== undefined) {
          await sendThreadMessage(view, generation, submissionId, payload.body, payload.formattedBody ?? null, replyId, payload.mentionedUserIds, true);
        } else {
          await sendThreadMessage(view, generation, submissionId, payload.body, payload.formattedBody ?? null, replyId, payload.mentionedUserIds);
        }
      }, consumeGifCommand ? undefined : gifUrl);
    } finally {
      setPendingSendKind((current) => (current === pending ? null : current));
    }
  }
  const { executeSlashCommand, isSlashCommandSubmitting } = useComposerSlashExecution(clientId, roomId, inputRef, {
    sendEmoteMessage: (body) => sendText(undefined, false, body),
  });
  const commandDraft = threadCommands.getDraft(displayedText.trim());
  const canExecuteCommand = commandDraft?.command.id === "me"
    ? ready && !isSlashCommandSubmitting
    : !readOnly && !pendingSubmission && !isSlashCommandSubmitting;
  const canSend = commandDraft?.command.behavior === "execute"
    ? canExecuteCommand
    : Boolean(ready && !gifCommandState && (!file || file.phase === "preview") && (displayedText.trim() || file));
  async function send() {
    if (!canSend) return;
    focus();
    closePickers();
    if (commandDraft?.command.behavior === "execute") {
      const result = await executeSlashCommand(commandDraft);
      if (result.ok && !result.draftHandled) setText("", 0);
      return;
    }
    if (text.trim()) {
      await sendText();
      const current = useDraftStore.getState();
      if (!current.entries[key] || current.submissions[key] || current.entries[key].draft.submission) return;
    }
    const currentFile = useThreadFiles.getState().files[key];
    if (posting.allowed && currentFile?.phase === "preview") await sendThreadFileItem(currentFile, t);
  }
  async function sendGif(gif: GifSearchResult, consumeCommand = false) {
    if (!ready) return;
    if (!gif.fullResUrl.trim() || gif.fullResUrl.length > 2000) {
      toast.error(t("timeline.thread.sendFailed", { defaultValue: "Couldn’t send to this thread. Your text is still in the draft." }));
      return;
    }
    closePickers();
    focus();
    if (clientId) {
      prepareSentRemoteGifPreview({
        clientId,
        previewUrl: gif.previewUrl,
        fullResUrl: gif.fullResUrl,
        customSearchUrl: surfaceProps.gifSearchUrl,
      });
    }
    // The compact picker replaces its /gif query. The toolbar picker leaves the current draft in place.
    if (consumeCommand) setText(gif.fullResUrl);
    await sendText(gif.fullResUrl, consumeCommand);
  }

  return <div ref={containerRef} data-message-composer="thread" className={cn("relative shrink-0 px-2", access === "writable" && "pb-2")}>
    <ComposerDraftStatus clientId={clientId} roomId={roomId} threadRootId={rootId} />
    <ArchivedThreadSubmissions target={target} drafts={entry?.archived} unreadableIds={entry?.unreadableArchivedIds} />
    {access === "writable" && entry?.draft.reply && !pendingTextClear && <ComposerReplyBanner replyingTo={entry.draft.reply}
      onClearReply={handoff || pendingHandoff ? undefined : () => { clearReply(); focus(); }} />}
    {submission === "failed" && <StatusPanel size="compact" variant="warning" role="alert" className="mb-1.5">
      {t("timeline.thread.sendFailed", { defaultValue: "Couldn’t send to this thread. Your text is still in the draft." })}
    </StatusPanel>}
    {(submission === "unknown" || submission === "archiveFailed") && handoff && <StatusPanel size="compact" variant="warning" role="alert" className="mb-1.5 sm:grid-cols-[minmax(0,1fr)]" action={<>
      <Button size="xs" variant="outline" onClick={() => {
        inputRef.current?.focus({ preventScroll: true });
        void checkSavedThreadSubmission(target);
      }}>
        {t("timeline.thread.checkDelivery", { defaultValue: "Check delivery" })}
      </Button>
      <Button size="xs" variant="ghost" onClick={() => {
        inputRef.current?.focus({ preventScroll: true });
        void startBlankThreadDraft(target, handoff.id);
      }}>{t("timeline.thread.startBlankDraft", { defaultValue: "Start a blank draft" })}</Button>
    </>}>
      {submission === "archiveFailed"
        ? t("timeline.thread.archiveFailed", { defaultValue: "Couldn’t archive this submission. Your original draft is still saved. Retry when secure storage is available." })
        : t("timeline.thread.unconfirmed", { defaultValue: "Delivery is unconfirmed. Check again after reconnecting, or start a blank draft to write another message. This submission stays saved." })}
    </StatusPanel>}
    <ComposerAccessNotice access={access} clientId={clientId} roomId={roomId} replacementAction={replacementAction} />
    {access === "writable" && <>
    {handoff?.gifUrl && (lockedHandoff || showPendingIndicator) && <p className="mb-1 truncate text-xs text-muted-foreground">{handoff.gifUrl}</p>}
    {file && <ThreadFilePreview item={file} ready={ready} available={threadAvailable} focus={focus} />}
    <ComposerInputSurface attachmentTargetKey={key} clientId={clientId} {...surfaceProps} placeholder={label} attachmentInputRef={attachmentInputRef}
      gifSendDisabled={controlsDisabled} compactGifPickerOpen={Boolean(ready && surfaceProps.compactGifPickerOpen)}
      attachmentOptions={{ label: t("timeline.thread.attachFile", { defaultValue: "Attach file to thread" }),
        multiple: false, disabled: controlsDisabled || Boolean(file) }}
      sendLabel={!pendingTextClear && file?.phase === "preview" && !displayedText.trim() ? t("timeline.thread.sendFile", { defaultValue: "Send file" }) : undefined}
      isUploadingAttachment={uploading} canSend={canSend} isSending={showPendingIndicator || file?.phase === "submitting"}
      canEditPreviousMessage={!readOnly && !pendingSubmission && canEditPreviousMessage} onEditPreviousMessage={handleEditShortcut}
      onValueChange={(next, cursor) => changeEditor(next, cursor, (value, position) => {
        updateText(value, position);
        closePickers();
      })}
      onSubmit={() => { void send(); }}
      onAttachmentInputChange={({ currentTarget }) => {
        const files = Array.from(currentTarget.files ?? []);
        currentTarget.value = "";
        addFiles(files);
      }}
      onPasteFiles={addFiles} onSelectGif={sendGif} onSelectCompactGif={gif => sendGif(gif, true)} />
    </>}
  </div>;
}
