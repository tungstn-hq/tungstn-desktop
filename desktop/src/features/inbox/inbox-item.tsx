import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AvatarInteractionTrigger } from "@/components/avatar-motion";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { NotificationBadge } from "@/components/ui/notification-badge";
import type { MemberInfo } from "@/core/types";
import {
  formatTimelineTimestamp,
  getTimelineMessageContentPreview,
  RichTextPreview,
  TIMELINE_ITEM_ROW_CLASS,
  TimelineItemLayout,
} from "@/features/timeline";
import { cn } from "@/lib/utils";
import { colorFor } from "@/shared/user-presentation";
import { inboxRowKey, type InboxRow } from "./inbox-model";
import type { MentionPreview } from "./use-inbox-mention-previews";

function renderMentionPreview(
  row: InboxRow,
  mentionPreview: MentionPreview | undefined,
  labels: { mentionedYou: string; deleted: string; encrypted: string },
): ReactNode {
  if (!mentionPreview || mentionPreview === "loading" || mentionPreview === "unavailable") {
    return <RichTextPreview body={labels.mentionedYou} />;
  }
  if (
    mentionPreview === "deleted"
    || mentionPreview.is_redacted
    || mentionPreview.content.type === "Redacted"
  ) {
    return <RichTextPreview body={labels.deleted} />;
  }
  if (mentionPreview.content.type === "Encrypted") {
    return <RichTextPreview body={labels.encrypted} />;
  }

  const rawBody = getTimelineMessageContentPreview(mentionPreview.content);
  if (!rawBody.trim()) {
    return <RichTextPreview body={labels.mentionedYou} />;
  }
  const senderLabel = mentionPreview.sender_name?.trim() || mentionPreview.sender_id;
  const isEmote = mentionPreview.content.type === "Emote";
  const showSender = Boolean(senderLabel) && (isEmote || !row.room.is_direct || senderLabel !== row.room.display_name);
  if (!showSender) {
    return <RichTextPreview body={rawBody} />;
  }

  const senderToneClassName = row.mentionRead === true ? "text-muted-foreground" : "text-foreground/80";
  return (
    <span className="flex min-w-0 items-baseline gap-1 text-sm leading-relaxed text-muted-foreground">
      <span className={cn("h-lh max-w-[35%] shrink-0 truncate font-medium", senderToneClassName)}>
        {isEmote ? senderLabel : `${senderLabel}:`}
      </span>
      {" "}
      <span className="min-w-0 flex-1">
        <RichTextPreview body={rawBody} />
      </span>
    </span>
  );
}

export function InboxItem({ row, directPartner, mentionPreview, onFocus, onOpen }: {
  row: InboxRow;
  directPartner?: MemberInfo | null;
  mentionPreview?: MentionPreview;
  onFocus: () => void;
  onOpen: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation();
  const { room, unread, highlights } = row;
  const time = row.mention?.timestamp ?? room.last_event_timestamp;
  const timestamp = time === null ? "" : formatTimelineTimestamp(time);
  const isMention = Boolean(row.mention);
  const isReadMention = isMention && row.mentionRead === true;
  const isUnreadMention = isMention && !isReadMention;
  const isFallbackMention = !isMention && row.mentionFallback === true;
  const isOneOnOneDirect = room.is_direct && room.member_count === 2;
  let avatarSrc: string | null | undefined = room.avatar_url;
  if (room.is_direct) {
    avatarSrc = isOneOnOneDirect ? directPartner?.avatar_url : null;
  }
  const avatarFallback = isOneOnOneDirect
    ? directPartner?.display_name?.trim() || room.display_name
    : room.display_name;
  const avatarUserId = isOneOnOneDirect ? directPartner?.user_id ?? null : null;
  const avatarColorId = isOneOnOneDirect ? directPartner?.user_id ?? room.room_id : room.room_id;
  const avatarFallbackColor = colorFor(avatarColorId);

  let preview: ReactNode;
  if (row.mention) {
    preview = renderMentionPreview(row, mentionPreview, {
      mentionedYou: t("inbox.mentionedYou", { defaultValue: "You were mentioned" }),
      deleted: t("timeline.message.deleted", { defaultValue: "Message deleted" }),
      encrypted: t("timeline.message.encrypted.title", { defaultValue: "Encrypted message unavailable" }),
    });
  } else if (isFallbackMention) {
    const fallbackLabel = t("inbox.mentionCount", {
      defaultValue: "{{count}} unread mentions",
      defaultValue_one: "{{count}} unread mention",
      count: highlights,
    });
    preview = <RichTextPreview body={room.last_event_preview || fallbackLabel} />;
  } else {
    preview = (
      <RichTextPreview
        body={room.last_event_preview || t("inbox.noPreview", { defaultValue: "No preview available" })}
      />
    );
  }

  let statusIndicator: ReactNode = null;
  if (isUnreadMention) {
    statusIndicator = (
      <span
        data-slot="unread-mention-dot"
        className="size-2 shrink-0 self-center rounded-full bg-destructive"
        aria-label={t("inbox.unreadMention", { defaultValue: "Unread mention" })}
      />
    );
  } else if (isFallbackMention && highlights > 0) {
    statusIndicator = (
      <NotificationBadge
        count={highlights}
        size="sm"
        className="self-center"
        aria-label={t("inbox.mentionCount", {
          defaultValue: "{{count}} unread mentions",
          defaultValue_one: "{{count}} unread mention",
          count: highlights,
        })}
      />
    );
  } else if (!isReadMention && (unread > 0 || highlights > 0)) {
    statusIndicator = (
      <Badge
        className="h-5 shrink-0 self-center py-0"
        aria-label={t("inbox.unreadCount", { defaultValue: "{{count}} unread", count: unread })}
      >
        {unread || "•"}
      </Badge>
    );
  } else if (!isReadMention && room.is_marked_unread === true) {
    statusIndicator = (
      <span
        data-slot="inbox-marked-unread-dot"
        className="size-2 shrink-0 self-center rounded-full bg-primary"
        aria-label={t("inbox.markedUnread", { defaultValue: "Marked unread" })}
      />
    );
  }

  const titleClassName = isReadMention
    ? "min-w-0 flex-1 truncate text-sm font-medium text-foreground/80"
    : "min-w-0 flex-1 truncate text-sm font-bold text-primary";

  return (
    <AvatarInteractionTrigger>
      <Button
        type="button"
        variant="ghost"
        data-inbox-row={inboxRowKey(row)}
        data-mention-event-id={row.mention?.eventId}
        data-mention-read={isReadMention ? "true" : undefined}
        className={cn(
          TIMELINE_ITEM_ROW_CLASS,
          "mt-1 block h-auto min-w-0 w-full whitespace-normal px-2.5 text-left font-normal",
          isReadMention && "opacity-75 hover:opacity-100",
        )}
        onFocus={onFocus}
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <TimelineItemLayout
          as="span"
          avatarClassName="left-3.5"
          avatar={(
            <span className="flex" aria-hidden="true">
              <Avatar
                userId={avatarUserId}
                roomId={room.is_direct ? room.room_id : undefined}
                clientId={room.client_id}
                src={avatarSrc}
                alt=""
                fallback={avatarFallback}
                fallbackColor={avatarFallbackColor}
                size="lg"
                className="h-9 w-9"
              />
            </span>
          )}
          header={(
            <>
              <span className={titleClassName} title={room.display_name}>{room.display_name}</span>
              {timestamp && <time className="mx_MessageTimestamp shrink-0 text-xs text-muted-foreground" dateTime={new Date(time!).toISOString()}>{timestamp}</time>}
              {statusIndicator}
            </>
          )}
        >
          {preview}
        </TimelineItemLayout>
      </Button>
    </AvatarInteractionTrigger>
  );
}
