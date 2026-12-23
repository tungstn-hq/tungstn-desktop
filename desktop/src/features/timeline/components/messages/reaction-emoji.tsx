import { cn } from "@/lib/utils";
import { getRoomEmoticonShortcodeFromToken, type RenderedEmoticon } from "../emoticons/emoticon-rendering";
import { TrackedRoomEmoticonImage } from "../emoticons/tracked-room-emoticon-image";

export interface ReactionEmojiProps {
  clientId: string;
  roomId: string;
  reactionKey: string;
  roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;
  autoplayGifs?: boolean;
  forceAnimate?: boolean;
  className?: string;
}

export function ReactionEmoji({
  clientId,
  roomId,
  reactionKey,
  roomEmoticonMap,
  autoplayGifs,
  forceAnimate = false,
  className,
}: ReactionEmojiProps) {
  const shortcode = getRoomEmoticonShortcodeFromToken(reactionKey);
  const emoticon = shortcode ? roomEmoticonMap.get(shortcode) : undefined;
  return (
    <span aria-hidden="true" className={cn("block min-w-0 max-w-full truncate text-base leading-none", className)}>
      {emoticon ? (
        <TrackedRoomEmoticonImage clientId={clientId} roomId={roomId} emojiId={emoticon.emojiId}
          src={emoticon.src} mimeType={emoticon.mime ?? null} autoplayGifs={autoplayGifs}
          forceAnimate={forceAnimate} hasLocalVerifiedCopy={emoticon.hasLocalVerifiedCopy}
          alt={reactionKey} className="block size-[1em] rounded object-contain" />
      ) : reactionKey}
    </span>
  );
}
