import { useEffect, useRef, useState, type MouseEvent } from "react";
import { reactionPickerId } from "./use-timeline-reaction-picker";
import { SmilePlus, Spool, CornerUpLeft, Braces, Trash2, Pencil, Check } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ConnectedUserName, USERNAME_BLEED_CLASS, type UsernameSurface } from "@/features/profile";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { getTimelineEventRawJson } from "@/core/bridge/rooms";
import type { ReactionExtraMetadata, TimelineEventData } from "@/core/types";
import type { ReplyPreviewEvent } from "@/features/timeline/model/reply-preview-event";
import { formatTimelineEventJsonForClipboard } from "../../model/timeline-event-json";
import { useClipboardCopy } from "@/hooks/use-clipboard-copy";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import { recordEmojiMartFrequentReaction, type QuickReactionItem } from "../emoji-mart-frequent";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import { ReactionEmoji } from "./reaction-emoji";
import { sanitizeReactionShortcode } from "./reaction-key";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { RoomPinAction } from "../chat/room-pin-actions";
import { isRtcNotificationVideoCall } from "./rtc-notification";

export { MessageDeleteDialog, type MessageRedactionRequest } from "./message-delete-dialog";
export { ReactionPills } from "./message-reactions";

const COPY_FEEDBACK_MS = 1200;

export function getTimelineMessageContentPreview(content: TimelineEventData["content"]): string {
  switch (content.type) {
    case "Text":
    case "Notice":
    case "Emote":
      return content.body;
    case "Image":
      return "📷 Image";
    case "Video":
      return "🎬 Video";
    case "File":
      return `📎 ${content.body}`;
    case "Audio":
      return "🎵 Audio";
    case "Location":
      return `📍 ${content.body}`;
    case "Sticker":
      return "🔖 Sticker";
    case "RtcNotification":
      return content.declined_by_user_ids.length > 0
        ? "☎ Call declined"
        : isRtcNotificationVideoCall(content)
          ? "☎ Video call"
          : "☎ Voice call";
    case "RtcDecline":
      return "☎ Call declined";
    case "State":
      return content.description;
    case "Redacted":
      return "(deleted)";
    case "Encrypted":
      return "🔒 Encrypted message";
    default:
      return "(unsupported event)";
  }
}

interface MessageInlineActionsProps {
  clientId: string;
  roomId: string;
  event: TimelineEventData;
  visible: boolean;
  isPickerOpen: boolean;
  developerMode: boolean;
  canReact: boolean;
  canPin?: boolean;
  canRemoveReaction?: boolean;
  requireDeleteConfirmation?: boolean;
  quickReactions: QuickReactionItem[];
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
  autoplayGifs?: boolean;
  onToggleReaction: (eventId: string, key: string, metadata?: ReactionExtraMetadata) => void;
  onReply: (() => void) | null;
  threadAction?: { start: boolean; open: (trigger: HTMLButtonElement) => void };
  onEdit: (() => void) | null;
  onOpenPicker: (eventId: string, anchorRect: DOMRect) => void;
  onRedact: (() => void) | null;
  onRequestRedact: ((trigger: HTMLButtonElement) => void) | null;
  canRedact: boolean;
}

function ActionSeparator() {
  return <div className="mx-0.5 h-4 w-px bg-border" />;
}

interface TimelineEventCopyJsonButtonProps {
  clientId?: string;
  roomId?: string;
  event: TimelineEventData;
}

export function TimelineEventCopyJsonButton({
  clientId,
  roomId,
  event,
}: TimelineEventCopyJsonButtonProps) {
  const { t } = useTranslation();
  const { copiedValue, copy } = useClipboardCopy<boolean>(event, COPY_FEEDBACK_MS);
  const fetchRequestRef = useRef(0);
  useEffect(() => {
    return () => {
      fetchRequestRef.current += 1;
    };
  }, [clientId, roomId, event]);
  const copied = copiedValue === true;
  const handleCopy = async () => {
    const requestId = ++fetchRequestRef.current;
    const rawJson =
      clientId && roomId && event.remote_event_id
        ? await getTimelineEventRawJson(clientId, roomId, event.remote_event_id).catch(() => null)
        : null;
    if (fetchRequestRef.current !== requestId) return;
    await copy(formatTimelineEventJsonForClipboard(event, rawJson), true);
  };

  return (
    <SimpleTooltip content={
        copied
          ? t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" })
          : t("timeline.message.actions.copyEventJson", { defaultValue: "Copy event JSON" })
      }>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => {
          void handleCopy();
        }}
        className="h-7 w-7"
        aria-label={
          copied
            ? t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" })
            : t("timeline.message.actions.copyEventJson", { defaultValue: "Copy event JSON" })
        }
      >
        {copied ? (
          <Check className="size-3.5 text-success" aria-hidden="true" />
        ) : (
          <Braces className="size-3.5 text-muted-foreground" aria-hidden="true" />
        )}
      </Button>
    </SimpleTooltip>
  );
}

export function MessageInlineActions({
  clientId,
  roomId,
  event,
  visible,
  isPickerOpen,
  developerMode,
  canReact,
  canPin,
  canRemoveReaction = true,
  requireDeleteConfirmation = false,
  quickReactions,
  roomEmoticonMap,
  autoplayGifs,
  onToggleReaction,
  onReply,
  threadAction,
  onEdit,
  onOpenPicker,
  onRedact,
  onRequestRedact,
  canRedact,
}: MessageInlineActionsProps) {
  const { t } = useTranslation();
  const matrixEventId = event.remote_event_id;
  const pickerButtonRef = useRef<HTMLButtonElement>(null);
  const [hoveredQuickReaction, setHoveredQuickReaction] = useState<string | null>(null);
  const [focusedQuickReaction, setFocusedQuickReaction] = useState<string | null>(null);
  const hasReactionActions = canReact && Boolean(matrixEventId);
  const hasReplyAction = Boolean(onReply);
  const hasEditAction = Boolean(onEdit);
  const hasRedactAction = canRedact && Boolean(onRedact);
  const hasActionBeforeDeveloper =
    hasReactionActions || hasReplyAction || hasEditAction || hasRedactAction;

  const deleteLabel = requireDeleteConfirmation
    ? t("timeline.message.actions.confirmDelete", { defaultValue: "Delete message" })
    : t("timeline.message.actions.deleteWithShortcut", { defaultValue: "Delete message (Shift+click to skip confirmation)" });
  const handleDeleteClick = (e: MouseEvent<HTMLButtonElement>) => {
    if (!onRedact) return;
    if ((e.shiftKey && !requireDeleteConfirmation) || !onRequestRedact) {
      onRedact();
    } else {
      onRequestRedact(e.currentTarget);
    }
  };

  return (
    <div
      className={`absolute right-2 -top-1 z-20 flex -translate-y-[65%] items-center gap-px rounded-lg border border-border bg-card px-1 py-0.5 shadow-md transition-opacity ${
        visible
          ? "opacity-100"
          : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100"
      }`}
    >
      {hasReactionActions && matrixEventId && (
        <>
          {quickReactions.map((item) => {
            const actionLabel = t("timeline.reactions.reactWith", {
              emoji: item.label,
              defaultValue: "React with {{emoji}}",
            });
            return (
              <Button
                key={item.wireKey}
                type="button"
                variant="ghost"
                size="icon"
                onMouseOver={(event) => {
                  if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
                  setHoveredQuickReaction(item.wireKey);
                }}
                onMouseLeave={() => setHoveredQuickReaction((current) => current === item.wireKey ? null : current)}
                onMouseOut={(event) => {
                  if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
                  const nextTarget = event.relatedTarget;
                  if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
                    setHoveredQuickReaction((current) => current === item.wireKey ? null : current);
                  }
                }}
                onFocus={() => setFocusedQuickReaction(item.wireKey)}
                onBlur={() => setFocusedQuickReaction((current) => current === item.wireKey ? null : current)}
                onClick={() => {
                  recordEmojiMartFrequentReaction(item.frequentToken, roomEmoticonMap);
                  const shortcode = isMxcUrl(item.wireKey)
                    ? sanitizeReactionShortcode(item.shortcode)
                    : null;
                  if (shortcode) {
                    onToggleReaction(matrixEventId, item.wireKey, { shortcode });
                  } else {
                    onToggleReaction(matrixEventId, item.wireKey);
                  }
                }}
                className="h-7 w-7 text-base"
                disabled={!canRemoveReaction && event.reactions.some((group) => group.key === item.wireKey && group.includes_self)}
                title={actionLabel}
                aria-label={actionLabel}
              >
                <ReactionEmoji
                  className="text-xl"
                  clientId={clientId}
                  roomId={roomId}
                  reactionKey={item.wireKey}
                  roomEmoticonMap={roomEmoticonMap}
                  autoplayGifs={autoplayGifs}
                  forceAnimate={hoveredQuickReaction === item.wireKey || focusedQuickReaction === item.wireKey}
                />
              </Button>
            );
          })}

          <ActionSeparator />

          <SimpleTooltip content={t("timeline.reactions.more", { defaultValue: "More reactions" })}>
            <Button
              ref={pickerButtonRef}
              aria-expanded={isPickerOpen}
              aria-controls={isPickerOpen ? reactionPickerId(matrixEventId) : undefined}
              data-emoji-picker-button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => {
                const rect = pickerButtonRef.current?.getBoundingClientRect();
                if (!rect) return;
                onOpenPicker(matrixEventId, rect);
              }}
              className={`h-7 w-7 ${
                isPickerOpen ? "bg-accent" : ""
              }`}
              aria-label={t("timeline.reactions.more", { defaultValue: "More reactions" })}
            >
              <SmilePlus className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        </>
      )}

      {onReply && (
        <>
          {hasReactionActions && <ActionSeparator />}
          <SimpleTooltip content={t("timeline.message.actions.reply", { defaultValue: "Reply" })}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={onReply}
              aria-label={t("timeline.message.actions.reply", { defaultValue: "Reply" })}
            >
              <CornerUpLeft className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        </>
      )}

      {canPin && event.is_remote && matrixEventId && <RoomPinAction eventId={matrixEventId} />}

      {threadAction && (
        <SimpleTooltip content={threadAction.start
          ? t("timeline.thread.start", { defaultValue: "Start thread" })
          : t("timeline.thread.reply", { defaultValue: "Reply in thread" })}>
          <Button type="button" variant="ghost" size="icon-sm" onClick={(e) => threadAction.open(e.currentTarget)}
            aria-label={threadAction.start ? t("timeline.thread.start", { defaultValue: "Start thread" })
              : t("timeline.thread.reply", { defaultValue: "Reply in thread" })}>
            <Spool className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </Button>
        </SimpleTooltip>
      )}

      {onEdit && (
        <>
          {(hasReactionActions || hasReplyAction) && <ActionSeparator />}
          <SimpleTooltip content={t("timeline.message.actions.edit", { defaultValue: "Edit message" })}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={onEdit}
              aria-label={t("timeline.message.actions.edit", { defaultValue: "Edit message" })}
            >
              <Pencil className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        </>
      )}

      {canRedact && onRedact && (
        <>
          {(hasReactionActions || hasReplyAction || hasEditAction) && <ActionSeparator />}
          <SimpleTooltip content={deleteLabel}>
            <Button
              type="button"
              variant="destructive-ghost"
              size="icon-sm"
              data-message-delete
              onClick={handleDeleteClick}
              aria-label={deleteLabel}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        </>
      )}

      {developerMode && (
        <>
          {hasActionBeforeDeveloper && <ActionSeparator />}
          <TimelineEventCopyJsonButton clientId={clientId} roomId={roomId} event={event} />
        </>
      )}
    </div>
  );
}

interface ReplyPreviewProps {
  clientId: string;
  highlighted?: boolean;
  selfMention?: boolean;
  repliedTo: ReplyPreviewEvent | null;
  onScrollTo: () => void;
}

export function ReplyPreview({ clientId, repliedTo, onScrollTo, highlighted = false, selfMention = false }: ReplyPreviewProps) {
  if (!repliedTo) return null;

  const name = repliedTo.sender_name || repliedTo.sender_id;
  const preview = getTimelineMessageContentPreview(repliedTo.content);
  let surface: UsernameSurface = "reply";
  if (selfMention) surface = "reply-mention";
  if (highlighted) surface = "reply-highlight";

  return (
    <Button
      type="button"
      variant="ghost"
      size="inline"
      onClick={onScrollTo}
      title={`${name}: ${preview}`}
      className="group relative mb-0.5 w-full max-w-full min-w-0 justify-start overflow-visible py-0.5 pr-0 text-left text-xs leading-4 text-muted-foreground"
    >
      <span
        aria-hidden="true"
        data-reply-connector
        className="absolute -left-8 top-2.5 h-[1.125rem] w-8 rounded-tl-md border-l-2 border-t-2 border-muted-foreground/35 transition-none group-hover:border-muted-foreground/60"
      />
      <span className="relative flex min-w-0 max-w-full items-center gap-x-1.5 overflow-x-clip whitespace-nowrap">
        <Avatar
          userId={repliedTo.sender_id}
          src={repliedTo.sender_avatar_url}
          alt=""
          fallback={name}
          clientId={clientId}
          size="xs"
          className="h-4! w-4! after:hidden"
          fallbackClassName="text-xs font-bold text-muted-foreground ring-1 ring-border"
        />
        <span className={`box-content max-w-[12rem] shrink-0 truncate font-bold leading-4 text-primary underline-offset-2 hover:underline ${USERNAME_BLEED_CLASS}`}><ConnectedUserName clientId={clientId} userId={repliedTo.sender_id} text={name} surface={surface} /></span>
        <span className="min-w-0 flex-1 truncate leading-4 text-muted-foreground underline-offset-2 hover:text-foreground/80 hover:underline">{preview}</span>
      </span>
    </Button>
  );
}
