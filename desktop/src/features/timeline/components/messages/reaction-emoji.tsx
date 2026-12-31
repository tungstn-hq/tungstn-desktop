import { ImageOff } from "lucide-react";
import { cn } from "@/lib/utils";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import { TrackedRoomEmoticonImage } from "../emoticons/tracked-room-emoticon-image";
import { resolveReactionPresentation } from "./reaction-key";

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
  const presentation = resolveReactionPresentation(reactionKey, roomEmoticonMap);
  let content;
  if (presentation.kind === "known-custom") {
    content = (
      <TrackedRoomEmoticonImage
        clientId={clientId}
        roomId={roomId}
        emojiId={presentation.emoticon.emojiId}
        src={presentation.src}
        mimeType={presentation.emoticon.mime ?? null}
        autoplayGifs={autoplayGifs}
        forceAnimate={forceAnimate}
        hasLocalVerifiedCopy={presentation.emoticon.hasLocalVerifiedCopy}
        alt={`:${presentation.shortcode}:`}
        fallback={<span className="truncate text-xs leading-none">:{presentation.shortcode}:</span>}
        className="block size-[1em] rounded object-contain"
      />
    );
  } else if (presentation.kind === "foreign-mxc") {
    content = (
      <TrackedRoomEmoticonImage
        clientId={clientId}
        roomId={roomId}
        emojiId={null}
        src={presentation.mxcUrl}
        mimeType={null}
        autoplayGifs={autoplayGifs}
        forceAnimate={forceAnimate}
        hasLocalVerifiedCopy={false}
        allowPosterOriginalFallback={false}
        alt=""
        fallback={<ImageOff className="block size-[1em] text-muted-foreground/70" aria-hidden="true" />}
        className="block size-[1em] rounded object-contain"
      />
    );
  } else {
    content = presentation.text;
  }

  return (
    <span aria-hidden="true" className={cn("block min-w-0 max-w-full truncate text-base leading-none", className)}>
      {content}
    </span>
  );
}
