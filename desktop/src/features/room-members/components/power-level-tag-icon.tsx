import type { PowerLevelTagIcon as TagIconDto } from "@/core/types";
import { MemberRoleIcon } from "@/components/members/member-role-icon";
import { cn } from "@/lib/utils";
import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import { roleForBuiltInIcon, type BuiltInTagIcon, type ResolvedTag } from "../model/power-level-tags";

export interface PowerLevelTagIconProps {
  clientId?: string | null;
  tag?: Pick<ResolvedTag, "icon" | "builtInIcon" | "name"> | null;
  icon?: TagIconDto | null;
  builtInIcon?: BuiltInTagIcon | null;
  showBuiltInFallback?: boolean;
  className?: string;
}

export function PowerLevelTagIcon({
  clientId,
  tag,
  icon,
  builtInIcon,
  showBuiltInFallback = false,
  className,
}: PowerLevelTagIconProps) {
  const effectiveIcon = icon !== undefined ? icon : (tag?.icon ?? null);
  const effectiveBuiltIn = builtInIcon !== undefined ? builtInIcon : (tag?.builtInIcon ?? null);

  if (effectiveIcon?.kind === "emoji") {
    return (
      <span
        aria-hidden="true"
        data-slot="power-level-tag-icon"
        data-icon-kind="emoji"
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center text-[13px] leading-none",
          className,
        )}
      >
        {effectiveIcon.value}
      </span>
    );
  }

  if (effectiveIcon?.kind === "image") {
    const src = scopedEmoticonUrl(clientId, effectiveIcon.mxc);
    if (src) {
      return (
        <img
          src={src}
          alt=""
          aria-hidden="true"
          data-slot="power-level-tag-icon"
          data-icon-kind="image"
          width={16}
          height={16}
          className={cn("size-4 shrink-0 rounded-xs object-contain", className)}
        />
      );
    }
  }

  if (showBuiltInFallback && effectiveBuiltIn) {
    return (
      <MemberRoleIcon
        role={roleForBuiltInIcon(effectiveBuiltIn)}
        className={cn("size-4 shrink-0", className)}
      />
    );
  }

  return null;
}
