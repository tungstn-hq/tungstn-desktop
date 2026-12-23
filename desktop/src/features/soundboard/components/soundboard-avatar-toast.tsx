import type { ReactNode } from "react";
import { Volume2, VolumeX } from "lucide-react";
import { cn } from "@/lib/utils";
import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import { useSoundboardAudioPreferenceStore } from "../state/soundboard-audio-preferences";
import {
  useSoundboardStore,
  type ActiveSoundboardToast,
} from "../state/soundboard-store";

export interface SoundboardAvatarToastProps {
  clientId: string;
  senderUserId?: string | null;
  senderIdentity?: string | null;
  senderIdentities?: readonly string[];
  sessionId?: string | null;
  roomId?: string | null;
  variant: "tile" | "compact";
  className?: string;
}

function matchesToastSender(
  toast: ActiveSoundboardToast,
  senderUserId: string | null | undefined,
  senderIdentity: string | null | undefined,
  senderIdentities: readonly string[] | undefined,
): boolean {
  if (senderUserId && toast.senderUserId === senderUserId) {
    return true;
  }
  if (senderIdentity && toast.senderIdentity === senderIdentity) {
    return true;
  }
  if (
    senderIdentities
    && senderIdentities.length > 0
    && senderIdentities.includes(toast.senderIdentity)
  ) {
    return true;
  }
  return false;
}

export function SoundboardAvatarToast({
  clientId,
  senderUserId,
  senderIdentity,
  senderIdentities,
  sessionId,
  roomId,
  variant,
  className,
}: SoundboardAvatarToastProps) {
  const normalizedSessionId = sessionId?.trim() || null;
  const normalizedRoomId = roomId?.trim() || null;

  const activeToast = useSoundboardStore((state) => {
    if (!normalizedSessionId) return null;
    for (let i = state.activeToasts.length - 1; i >= 0; i -= 1) {
      const candidate = state.activeToasts[i];
      if (!candidate) continue;
      if (candidate.clientId !== clientId) continue;
      if (candidate.sessionId !== normalizedSessionId) {
        continue;
      }
      if (normalizedRoomId && candidate.roomId !== normalizedRoomId) {
        continue;
      }
      if (
        matchesToastSender(
          candidate,
          senderUserId,
          senderIdentity,
          senderIdentities,
        )
      ) {
        return candidate;
      }
    }
    return null;
  });

  const masterMuted = useSoundboardAudioPreferenceStore(
    (state) => state.isMuted || state.masterVolume <= 0,
  );
  const effectiveSenderUserId =
    activeToast?.senderUserId || senderUserId || null;
  const senderMuted = useSoundboardAudioPreferenceStore((state) =>
    effectiveSenderUserId
      ? state.isSenderMuted(clientId, effectiveSenderUserId)
      : false,
  );

  if (!normalizedSessionId || !activeToast) return null;

  const isVisualOnly = masterMuted || senderMuted;
  const emojiImgSrc = scopedEmoticonUrl(clientId, activeToast.emojiUrl);
  const isCompact = variant === "compact";

  let iconContent: ReactNode;
  if (emojiImgSrc) {
    iconContent = (
      <img
        src={emojiImgSrc}
        alt=""
        aria-hidden="true"
        className={cn(
          "shrink-0 object-contain",
          isCompact ? "size-3" : "size-4",
        )}
      />
    );
  } else if (activeToast.emoji) {
    iconContent = (
      <span
        aria-hidden="true"
        className={cn("shrink-0 leading-none", isCompact ? "text-xs" : "text-sm")}
      >
        {activeToast.emoji}
      </span>
    );
  } else {
    iconContent = (
      <Volume2
        aria-hidden="true"
        className={cn("shrink-0 text-primary", isCompact ? "size-3" : "size-3.5")}
      />
    );
  }

  return (
    <div
      data-slot="soundboard-avatar-toast"
      data-variant={variant}
      data-soundboard-muted={isVisualOnly ? "true" : "false"}
      role="status"
      aria-live="polite"
      className={cn(
        "pointer-events-none inline-flex items-center gap-1 rounded-full font-medium shadow-sm",
        "animate-in fade-in zoom-in-95 duration-150 motion-reduce:animate-none",
        isCompact
          ? "max-w-28 shrink-0 bg-accent/90 px-1.5 py-0.5 text-[11px] leading-tight text-accent-foreground ring-1 ring-border/50"
          : "absolute left-1/2 top-2.5 z-10 max-w-[calc(100%-1.5rem)] -translate-x-1/2 bg-popover/90 px-2.5 py-1 text-xs text-popover-foreground shadow-md ring-1 ring-border/60 backdrop-blur-md",
        isVisualOnly && "opacity-85",
        className,
      )}
    >
      {iconContent}
      <span className="min-w-0 truncate">{activeToast.body}</span>
      {isVisualOnly && (
        <VolumeX
          aria-hidden="true"
          data-slot="soundboard-muted-indicator"
          className={cn(
            "shrink-0 text-muted-foreground",
            isCompact ? "size-2.5" : "size-3",
          )}
        />
      )}
    </div>
  );
}

