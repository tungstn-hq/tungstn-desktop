import type { AvatarSize } from "@/components/ui/avatar";
import { Avatar } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";
import { colorFor } from "@/shared/user-presentation";

export type VoiceParticipantRingStrength = "full" | "subtle" | "compact";

interface VoiceParticipantAvatarProps {
  avatarSize: AvatarSize;
  avatarUrl: string | null;
  clientId: string;
  displayName: string;
  isSpeaking: boolean;
  ringStrength: VoiceParticipantRingStrength;
  userId: string | null;
}

export function VoiceParticipantAvatar({
  avatarSize,
  avatarUrl,
  clientId,
  displayName,
  isSpeaking,
  ringStrength,
  userId,
}: VoiceParticipantAvatarProps) {
  const color = colorFor(userId ?? displayName);
  const speakingShadows: Record<VoiceParticipantRingStrength, string> = {
    full: `0 0 0 3px ${color}, 0 0 20px 6px ${color}55`,
    subtle: `0 0 0 2px ${color}, 0 0 10px 3px ${color}44`,
    compact: `0 0 0 2px ${color}`,
  };
  const ringStyle = isSpeaking
    ? { boxShadow: speakingShadows[ringStrength] }
    : undefined;
  const animatedScale = ringStrength !== "compact" && isSpeaking;

  return (
    <span
      data-slot="voice-participant-avatar"
      data-speaking={isSpeaking ? "true" : "false"}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center leading-none transition-transform duration-200 motion-reduce:transform-none motion-reduce:transition-none",
        animatedScale ? "scale-105" : "scale-100",
      )}
    >
      {isSpeaking && ringStrength !== "compact" ? (
        <span
          className="absolute inset-0 animate-ping rounded-full opacity-20 motion-reduce:hidden"
          style={{ backgroundColor: color }}
          aria-hidden="true"
        />
      ) : null}
      <span
        className="rounded-full transition-shadow duration-200 motion-reduce:transition-none"
        style={ringStyle}
      >
        <Avatar
          userId={userId}
          src={avatarUrl}
          alt={displayName}
          fallback={displayName}
          fallbackColor={color}
          clientId={clientId}
          size={avatarSize}
          className="block font-bold"
        />
      </span>
    </span>
  );
}
