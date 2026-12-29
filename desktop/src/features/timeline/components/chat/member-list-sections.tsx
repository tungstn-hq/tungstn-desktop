import { memo, useEffect, useMemo, useState } from "react";
import { AvatarInteractionTrigger } from "@/components/avatar-motion";
import { FuzzyHighlightParts } from "@/components/fuzzy-highlighted-text";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import type { MemberInfo } from "@/core/types";
import {
  ConnectedUserName,
  readableUsernameColors,
  useUsernameViewerPolicy,
} from "@/features/profile";
import {
  ParticipantContextMenu,
  PowerLevelTagIcon,
  type ParticipantRoleChangeContext,
  type ResolvedTag,
} from "@/features/room-members";
import { useUserInfoPopover } from "@/features/user-info-popover";
import { useVoiceParticipantMenuContext } from "@/features/voice";
import { cn } from "@/lib/utils";
import {
  MEMBER_CARD_ACTIVE_RING_CLASS,
  MEMBER_CARD_SURFACE_CLASS,
  MemberCardRowBody,
} from "@/shared/member-card-surface";
import { MemberCardBackgroundLayer } from "./member-card-background-layer";
import { highlightMemberDisplayName, highlightMemberUserId } from "./member-list-search";

export type MemberListDensity = "default" | "compact";

const MEMBER_COLORS = [
  "#6366f1", "#8b5cf6", "#ec4899", "#f43f5e",
  "#f97316", "#22c55e", "#14b8a6", "#3b82f6",
];

function colorFor(value: string): string {
  let hash = 0;
  for (let index = 0; index < value.length; index++) {
    hash = ((hash * 31) + value.charCodeAt(index)) >>> 0;
  }
  return MEMBER_COLORS[hash % MEMBER_COLORS.length] ?? MEMBER_COLORS[0]!;
}

export const MemberRow = memo(function MemberRow({
  member,
  clientId,
  roomId,
  density = "default",
  highlightQuery = "",
  roleChange,
  ownUserId,
  showMemberCardBackgrounds = false,
}: {
  member: MemberInfo;
  clientId: string;
  roomId: string;
  density?: MemberListDensity;
  highlightQuery?: string;
  roleChange?: ParticipantRoleChangeContext;
  ownUserId?: string | null;
  showMemberCardBackgrounds?: boolean;
}) {
  const name = member.display_name ?? member.user_id;
  const initial = name.slice(0, 1).toUpperCase();
  const { open: openPopover } = useUserInfoPopover();
  const voice = useVoiceParticipantMenuContext({
    clientId,
    userId: member.user_id,
    ownUserId: ownUserId ?? null,
    roomId,
  });
  const compact = density === "compact";
  const cardBackgroundEnabled = showMemberCardBackgrounds && !compact;
  const [hasActiveBackground, setHasActiveBackground] = useState(false);

  useEffect(() => {
    if (!cardBackgroundEnabled) setHasActiveBackground(false);
  }, [cardBackgroundEnabled]);

  const nameSurface = compact ? "compact" : "member";
  const userIdHighlightParts = highlightQuery
    ? highlightMemberUserId(member.user_id, highlightQuery)
    : undefined;
  let displayNameHighlightParts = userIdHighlightParts;
  if (highlightQuery && member.display_name !== null) {
    displayNameHighlightParts = highlightMemberDisplayName(member.display_name, highlightQuery);
  }
  const displayNameNode = (
    <ConnectedUserName
      clientId={clientId}
      userId={member.user_id}
      text={name}
      highlightParts={displayNameHighlightParts}
      surface={nameSurface}
    />
  );
  const userIdNode = userIdHighlightParts
    ? <FuzzyHighlightParts parts={userIdHighlightParts} />
    : member.user_id;
  const avatar = (
    <Avatar
      userId={member.user_id}
      src={member.avatar_url}
      alt={name}
      fallback={initial}
      fallbackColor={colorFor(member.user_id)}
      clientId={clientId}
      size={compact ? "xs" : "sm"}
    />
  );
  const rowButton = (
    <AvatarInteractionTrigger>
      <Button
        type="button"
        variant="ghost"
        data-username-hover
        className={cn(
          compact
            ? "group relative flex h-auto min-h-7 min-w-0 w-full justify-start gap-1.5 overflow-hidden rounded-md px-2 py-1 text-left"
            : `${MEMBER_CARD_SURFACE_CLASS} h-auto w-full justify-start text-left`,
          hasActiveBackground && `hover:bg-transparent ${MEMBER_CARD_ACTIVE_RING_CLASS} hover:ring-border/80`,
        )}
        onClick={(e) => openPopover(member.user_id, clientId, e.currentTarget.getBoundingClientRect(), roomId)}
      >
        {cardBackgroundEnabled && (
          <MemberCardBackgroundLayer
            clientId={clientId}
            userId={member.user_id}
            onActiveChange={setHasActiveBackground}
          />
        )}
        {compact ? (
          <>
            <div className="relative z-10 flex size-5 shrink-0 items-center justify-center">
              {avatar}
            </div>
            <div className="relative z-10 flex h-5 min-w-0 flex-1 items-center gap-1.5">
              <p className="min-w-0 flex-1 whitespace-nowrap text-xs font-medium leading-5 text-foreground">
                {displayNameNode}
              </p>
              <p className="min-w-0 max-w-[52%] truncate text-xs leading-5 text-muted-foreground">
                {userIdNode}
              </p>
            </div>
          </>
        ) : (
          <MemberCardRowBody
            avatar={avatar}
            displayName={displayNameNode}
            userId={userIdNode}
          />
        )}
      </Button>
    </AvatarInteractionTrigger>
  );

  return (
    <ParticipantContextMenu
      target={{
        clientId,
        userId: member.user_id,
        displayName: member.display_name,
        ownUserId: ownUserId ?? null,
        roleChange,
      }}
      voice={voice}
    >
      {rowButton}
    </ParticipantContextMenu>
  );
});

export function MemberSectionRow({
  clientId,
  tag,
  count,
  density,
}: {
  clientId: string;
  tag: ResolvedTag;
  count: number;
  density: MemberListDensity;
}) {
  const viewer = useUsernameViewerPolicy();
  const surface = density === "compact" ? "compact" : "member";
  const resolvedColor = useMemo(() => {
    if (!tag.color || viewer.forced) return undefined;
    const backgrounds = viewer.backgrounds[surface];
    if (backgrounds.length === 0) return tag.color;
    return readableUsernameColors([tag.color], backgrounds)?.[0] ?? tag.color;
  }, [surface, tag.color, viewer.backgrounds, viewer.forced]);

  return (
    <p
      data-slot="member-level-header"
      className={cn(
        "flex items-center gap-1.5 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground",
        density === "compact" ? "pt-1" : "pt-2",
      )}
    >
      <PowerLevelTagIcon
        clientId={clientId}
        tag={tag}
        showBuiltInFallback
        className={tag.icon ? "size-4 shrink-0" : "size-3 shrink-0"}
      />
      <span className="truncate" style={resolvedColor ? { color: resolvedColor } : undefined}>
        {tag.name}
      </span>
      <span className="shrink-0 tabular-nums">— {count}</span>
    </p>
  );
}
