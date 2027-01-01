import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Phone, PhoneOff } from "lucide-react";
import type { TimelineEventData } from "@/core/types";
import { useRtcCallStore } from "@/features/voice";
import { useClientStore } from "@/stores/client-store";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import { AudioMessage, FileMessage, ImageMessage, LocationMessage, StickerMessage, VideoMessage } from "../../renderers/media-message";
import { EmoteMessage, NoticeMessage, TextMessage } from "../../renderers/text-message";
import { EncryptedMessage } from "./encrypted-message";
import { isRtcNotificationCallActive, isRtcNotificationVideoCall } from "./rtc-notification";

interface MessageContentProps {
  clientId: string;
  roomId: string;
  event: Pick<TimelineEventData, "content" | "timeline_item_id" | "remote_event_id" | "event_or_transaction_id"
    | "sender_id" | "mentioned_user_ids" | "room_mention">;
  senderName: string;
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
  autoplayGifs: boolean;
  collapseImagesByDefault: boolean;
  previewMedia: boolean;
  previewUrls: boolean;
  autoLoadRemoteGifLinks?: boolean;
  undelivered: boolean;
}

interface MediaWithCaptionProps {
  children: ReactNode;
  clientId: string;
  roomId: string;
  eventId: string;
  caption?: string | null;
  formattedCaption?: string | null;
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
  mentionedUserIds: readonly string[];
  roomMention: boolean;
  autoplayGifs: boolean;
  previewUrls: boolean;
  undelivered: boolean;
}

function MediaWithCaption({
  children,
  clientId,
  roomId,
  eventId,
  caption,
  formattedCaption,
  roomEmoticonMap,
  mentionedUserIds,
  roomMention,
  autoplayGifs,
  previewUrls,
  undelivered,
}: MediaWithCaptionProps) {
  if (!caption?.trim()) return <>{children}</>;
  const hasFormattedCaption = Boolean(formattedCaption?.trim());

  return (
    <div className="space-y-1" data-timeline-media-with-caption="true">
      {children}
      <TextMessage
        clientId={clientId}
        roomId={roomId}
        eventId={`${eventId}:media-caption`}
        body={caption}
        formattedBody={hasFormattedCaption ? formattedCaption! : null}
        format={hasFormattedCaption ? "org.matrix.custom.html" : null}
        autoplayGifs={autoplayGifs}
        collapseImagesByDefault={false}
        previewMedia={false}
        previewUrls={previewUrls}
        roomEmoticonMap={roomEmoticonMap}
        mentionedUserIds={mentionedUserIds}
        roomMention={roomMention}
        undelivered={undelivered}
      />
    </div>
  );
}

export const MessageContent = memo(function MessageContent({
  clientId,
  roomId,
  event,
  senderName,
  roomEmoticonMap,
  autoplayGifs,
  collapseImagesByDefault,
  previewMedia,
  previewUrls,
  autoLoadRemoteGifLinks = false,
  undelivered,
}: MessageContentProps) {
  const { t } = useTranslation();
  const ownUserId = useClientStore((state) => state.myProfile?.user_id ?? null);
  const locallyDeclinedNotificationEventIds = useRtcCallStore(
    (state) => state.locallyDeclinedNotificationEventIds,
  );
  const { content } = event;
  const contentCacheId = event.timeline_item_id;

  if (content.type === "Text") {
    return (
      <TextMessage
        clientId={clientId}
        roomId={roomId}
        eventId={contentCacheId}
        body={content.body}
        formattedBody={content.formatted_body}
        format={content.format}
        autoplayGifs={autoplayGifs}
        collapseImagesByDefault={collapseImagesByDefault}
        previewMedia={previewMedia}
        previewUrls={previewUrls}
        autoLoadRemoteGifLinks={autoLoadRemoteGifLinks}
        roomEmoticonMap={roomEmoticonMap}
        mentionedUserIds={event.mentioned_user_ids}
        roomMention={event.room_mention}
        undelivered={undelivered}
      />
    );
  }

  if (content.type === "Notice") {
    return (
      <NoticeMessage
        clientId={clientId}
        roomId={roomId}
        eventId={contentCacheId}
        body={content.body}
        formattedBody={content.formatted_body}
        autoplayGifs={autoplayGifs}
        roomEmoticonMap={roomEmoticonMap}
        mentionedUserIds={event.mentioned_user_ids}
        roomMention={event.room_mention}
        undelivered={undelivered}
      />
    );
  }

  if (content.type === "Emote") {
    return (
      <EmoteMessage
        clientId={clientId}
        roomId={roomId}
        eventId={contentCacheId}
        senderName={senderName}
        body={content.body}
        formattedBody={content.formatted_body}
        autoplayGifs={autoplayGifs}
        roomEmoticonMap={roomEmoticonMap}
        mentionedUserIds={event.mentioned_user_ids}
        roomMention={event.room_mention}
        undelivered={undelivered}
      />
    );
  }

  if (content.type === "Image") {
    return (
      <MediaWithCaption
        clientId={clientId}
        roomId={roomId}
        eventId={contentCacheId}
        caption={content.caption}
        formattedCaption={content.formatted_caption}
        roomEmoticonMap={roomEmoticonMap}
        mentionedUserIds={event.mentioned_user_ids}
        roomMention={event.room_mention}
        autoplayGifs={autoplayGifs}
        previewUrls={previewUrls}
        undelivered={undelivered}
      >
        <ImageMessage
          autoplayGifs={autoplayGifs}
          collapseImagesByDefault={collapseImagesByDefault}
          body={content.filename ?? content.body}
          clientId={clientId}
          url={content.url}
          sourceJson={content.source_json}
          thumbnailUrl={content.thumbnail_url}
          mimeType={content.mime_type}
          thumbnailMimeType={content.thumbnail_mime_type}
          isAnimated={content.is_animated}
          blurhash={content.blurhash}
          width={content.width}
          height={content.height}
          size={content.size}
          previewMedia={previewMedia}
        />
      </MediaWithCaption>
    );
  }

  if (content.type === "Video") {
    return (
      <MediaWithCaption
        clientId={clientId}
        roomId={roomId}
        eventId={contentCacheId}
        caption={content.caption}
        formattedCaption={content.formatted_caption}
        roomEmoticonMap={roomEmoticonMap}
        mentionedUserIds={event.mentioned_user_ids}
        roomMention={event.room_mention}
        autoplayGifs={autoplayGifs}
        previewUrls={previewUrls}
        undelivered={undelivered}
      >
        <VideoMessage
          body={content.filename ?? content.body}
          clientId={clientId}
          url={content.url}
          sourceJson={content.source_json}
          mimeType={content.mime_type}
          size={content.size}
          thumbnailUrl={content.thumbnail_url}
          width={content.width}
          height={content.height}
          previewMedia={previewMedia}
        />
      </MediaWithCaption>
    );
  }

  if (content.type === "File") {
    return (
      <MediaWithCaption
        clientId={clientId}
        roomId={roomId}
        eventId={contentCacheId}
        caption={content.caption}
        formattedCaption={content.formatted_caption}
        roomEmoticonMap={roomEmoticonMap}
        mentionedUserIds={event.mentioned_user_ids}
        roomMention={event.room_mention}
        autoplayGifs={autoplayGifs}
        previewUrls={previewUrls}
        undelivered={undelivered}
      >
        <FileMessage
          clientId={clientId}
          body={content.filename ?? content.body}
          url={content.url}
          sourceJson={content.source_json}
          mimeType={content.mime_type}
          size={content.size}
          previewMedia={previewMedia}
        />
      </MediaWithCaption>
    );
  }

  if (content.type === "Audio") {
    return (
      <MediaWithCaption
        clientId={clientId}
        roomId={roomId}
        eventId={contentCacheId}
        caption={content.caption}
        formattedCaption={content.formatted_caption}
        roomEmoticonMap={roomEmoticonMap}
        mentionedUserIds={event.mentioned_user_ids}
        roomMention={event.room_mention}
        autoplayGifs={autoplayGifs}
        previewUrls={previewUrls}
        undelivered={undelivered}
      >
        <AudioMessage
          clientId={clientId}
          body={content.filename ?? content.body}
          url={content.url}
          sourceJson={content.source_json}
          mimeType={content.mime_type}
          durationMs={content.duration_ms}
          size={content.size}
          previewMedia={previewMedia}
        />
      </MediaWithCaption>
    );
  }

  if (content.type === "Location") {
    return (
      <LocationMessage
        body={content.body}
        geoUri={content.geo_uri}
      />
    );
  }

  if (content.type === "Sticker") {
    return (
      <StickerMessage
        clientId={clientId}
        body={content.body}
        url={content.url}
        sourceJson={content.source_json}
        mimeType={content.mime_type}
        width={content.width}
        height={content.height}
        size={content.size}
        thumbnailUrl={content.thumbnail_url}
        thumbnailSourceJson={content.thumbnail_source_json}
        thumbnailMimeType={content.thumbnail_mime_type}
        isAnimated={content.is_animated}
        previewMedia={previewMedia}
        autoplayGifs={autoplayGifs}
      />
    );
  }

  if (content.type === "Encrypted") {
    return <EncryptedMessage clientId={clientId} content={content} />;
  }

  if (content.type === "RtcNotification") {
    const notificationEventId = event.remote_event_id ?? event.event_or_transaction_id;
    const locallyDeclinedBySelf = locallyDeclinedNotificationEventIds.has(notificationEventId);
    const hasDecline = content.declined_by_user_ids.length > 0 || locallyDeclinedBySelf;
    const isOutgoing = ownUserId !== null && event.sender_id === ownUserId;
    const isIncoming = ownUserId !== null && event.sender_id !== ownUserId;
    const declinedBySelf =
      ownUserId !== null
      && (locallyDeclinedBySelf || content.declined_by_user_ids.includes(ownUserId));
    const declinedBySender = content.declined_by_user_ids.includes(event.sender_id);
    const isVideoCall = isRtcNotificationVideoCall(content);
    const isActiveCall = !hasDecline && isRtcNotificationCallActive(content);
    let label: string;
    if (hasDecline) {
      if (isOutgoing && declinedBySelf) {
        label = t("timeline.message.call.ended", { defaultValue: "Call ended" });
      } else if (isIncoming && declinedBySelf) {
        label = t("timeline.message.call.youDeclined", { defaultValue: "You declined the call" });
      } else if (isIncoming && declinedBySender) {
        label = t("timeline.message.call.ended", { defaultValue: "Call ended" });
      } else if (isOutgoing) {
        label = t("timeline.message.call.theyDeclined", { defaultValue: "They declined the call" });
      } else {
        label = t("timeline.message.call.declined", { defaultValue: "Call declined" });
      }
    } else if (isOutgoing) {
      label = isVideoCall
        ? t("timeline.message.call.outgoingVideo", { defaultValue: "Outgoing video call" })
        : t("timeline.message.call.outgoingVoice", { defaultValue: "Outgoing voice call" });
    } else if (isIncoming) {
      label = isVideoCall
        ? t("timeline.message.call.incomingVideo", { defaultValue: "Incoming video call" })
        : t("timeline.message.call.incomingVoice", { defaultValue: "Incoming voice call" });
    } else {
      label = isVideoCall
        ? t("timeline.message.call.video", { defaultValue: "Video call" })
        : t("timeline.message.call.voice", { defaultValue: "Voice call" });
    }
    let activeStatusLabel: string | null = null;
    if (isActiveCall) {
      activeStatusLabel = content.active_call?.is_joined
        ? t("timeline.message.call.inCall", { defaultValue: "In call" })
        : t("timeline.message.call.ongoing", { defaultValue: "Ongoing" });
    }
    const Icon = hasDecline ? PhoneOff : Phone;
    return (
      <p className="inline-flex min-w-0 items-center gap-1.5 text-sm italic text-muted-foreground">
        <Icon
          className={isActiveCall ? "h-3.5 w-3.5 shrink-0 text-success" : "h-3.5 w-3.5 shrink-0"}
          aria-hidden="true"
        />
        <span>{label}</span>
        {activeStatusLabel && (
          <span className="not-italic text-xs font-medium text-success">
            {`· ${activeStatusLabel}`}
          </span>
        )}
      </p>
    );
  }

  if (content.type === "RtcDecline") {
    const isOwnDecline = ownUserId !== null && event.sender_id === ownUserId;
    return (
      <p className="inline-flex min-w-0 items-center gap-1.5 text-sm italic text-muted-foreground">
        <PhoneOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>
          {isOwnDecline
            ? t("timeline.message.call.youDeclined", { defaultValue: "You declined the call" })
            : t("timeline.message.call.declined", { defaultValue: "Call declined" })}
        </span>
      </p>
    );
  }

  if (content.type === "Unknown") {
    return (
      <p className="text-sm italic text-muted-foreground">
        {t("timeline.message.errors.unsupportedEvent", {
          eventType: content.event_type,
          defaultValue: "Unsupported event ({{eventType}})",
        })}
      </p>
    );
  }

  return null;
});
