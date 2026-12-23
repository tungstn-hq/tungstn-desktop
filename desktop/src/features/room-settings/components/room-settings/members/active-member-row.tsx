import { useRef } from "react";
import {
  Ban,
  Copy,
  Loader2,
  MoreHorizontal,
  UserMinus,
  UserRound,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type { MemberInfo } from "@/core/types";
import type { ResolvedTag } from "@/features/room-members";
import { cn } from "@/lib/utils";
import { memberDisplayName } from "../../../model/member-role-options";
import { MemberRolePill } from "./member-role-pill";
import { MemberIdentityBlock, RowSelectionCheckbox } from "./member-row-primitives";
import type { RoleChoiceOption } from "./types";

export interface ActiveMemberRowProps {
  member: MemberInfo;
  clientId: string;
  kind: "room" | "space";
  resolvedTag: ResolvedTag;
  currentLevel: number;
  isCreator: boolean;
  isSelf: boolean;
  isMuted: boolean;
  isPending: boolean;
  editable: boolean;
  canMute: boolean;
  canUnmute: boolean;
  canKickTarget: boolean;
  canBanTarget: boolean;
  choices: readonly RoleChoiceOption[];
  lockReason: string | null;
  showLockTooltip: boolean;
  highlightQuery: string;
  selectMode: boolean;
  selected: boolean;
  selectable: boolean;
  onToggleSelect: (userId: string, shiftKey: boolean) => void;
  onInspectProfile: (member: MemberInfo, anchorRect: DOMRect) => void;
  onCopyMxid: (userId: string) => void;
  onSelectRole: (member: MemberInfo, choice: RoleChoiceOption) => void;
  onMute: (member: MemberInfo) => void;
  onUnmute: (userId: string, person: string) => void;
  onKick: (member: MemberInfo) => void;
  onBan: (member: MemberInfo) => void;
  registerRowRef?: (userId: string, el: HTMLButtonElement | null) => void;
}

export function ActiveMemberRow({
  member,
  clientId,
  kind,
  resolvedTag,
  currentLevel,
  isCreator,
  isSelf,
  isMuted,
  isPending,
  editable,
  canMute,
  canUnmute,
  canKickTarget,
  canBanTarget,
  choices,
  lockReason,
  showLockTooltip,
  highlightQuery,
  selectMode,
  selected,
  selectable,
  onToggleSelect,
  onInspectProfile,
  onCopyMxid,
  onSelectRole,
  onMute,
  onUnmute,
  onKick,
  onBan,
  registerRowRef,
}: ActiveMemberRowProps) {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const person = memberDisplayName(member);
  const showRoomMutedBadge = kind === "room" && isMuted;
  const showSpaceRestrictedBadge = kind === "space" && isMuted;
  const hasModerationActions = canMute || canUnmute || canKickTarget || canBanTarget;

  const removeLabel = kind === "space"
    ? t("roomPeople.actions.removeFromSpace", { defaultValue: "Remove from space" })
    : t("roomPeople.actions.removeFromRoom", { defaultValue: "Remove from room" });
  const banLabel = kind === "space"
    ? t("roomPeople.actions.banFromSpace", { defaultValue: "Ban from space" })
    : t("roomPeople.actions.banFromRoom", { defaultValue: "Ban from room" });

  const inspectFromRow = () => {
    const rect = rowRef.current?.getBoundingClientRect();
    if (rect) onInspectProfile(member, rect);
  };

  const renderMenuItems = (mode: "dropdown" | "context") => {
    const Item = mode === "dropdown" ? DropdownMenuItem : ContextMenuItem;
    const Separator = mode === "dropdown" ? DropdownMenuSeparator : ContextMenuSeparator;

    return (
      <>
        <Item onSelect={inspectFromRow}>
          <UserRound className="size-4" />
          {t("roomPeople.actions.viewProfile", { defaultValue: "View profile" })}
        </Item>
        <Item onSelect={() => onCopyMxid(member.user_id)}>
          <Copy className="size-4" />
          {t("roomPeople.actions.copyMxid", { defaultValue: "Copy Matrix ID" })}
        </Item>
        {hasModerationActions && (
          <>
            <Separator />
            {canMute && (
              <Item disabled={isPending} onSelect={() => onMute(member)}>
                <VolumeX className="size-4" />
                {t("roomPeople.actions.muteInRoom", { defaultValue: "Mute in this room" })}
              </Item>
            )}
            {canUnmute && (
              <Item disabled={isPending} onSelect={() => onUnmute(member.user_id, person)}>
                <Volume2 className="size-4" />
                {t("roomPeople.actions.unmute", { defaultValue: "Unmute" })}
              </Item>
            )}
            {canKickTarget && (
              <Item disabled={isPending} onSelect={() => onKick(member)}>
                <UserMinus className="size-4" />
                {removeLabel}
              </Item>
            )}
            {canBanTarget && (
              <Item variant="destructive" disabled={isPending} onSelect={() => onBan(member)}>
                <Ban className="size-4" />
                {banLabel}
              </Item>
            )}
          </>
        )}
      </>
    );
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={rowRef}
          data-slot="member-row"
          data-user-id={member.user_id}
          className={cn(
            "group/row flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-2.5 hover:bg-muted/30",
            selected && "bg-accent/35",
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {selectMode && (
              <RowSelectionCheckbox
                userId={member.user_id}
                person={person}
                selected={selected}
                selectable={selectable}
                disabledReason={lockReason}
                onToggleSelect={onToggleSelect}
              />
            )}
            <MemberIdentityBlock
              clientId={clientId}
              userId={member.user_id}
              displayName={member.display_name}
              avatarUrl={member.avatar_url}
              highlightQuery={highlightQuery}
              identityRef={registerRowRef ? (el) => registerRowRef(member.user_id, el) : undefined}
              onInspectProfile={(rect) => onInspectProfile(member, rect)}
              onCopyMxid={() => onCopyMxid(member.user_id)}
              badges={(
                <>
                  {isSelf && (
                    <Badge variant="outline" className="h-4 px-1.5 py-0 text-[10px] font-medium">
                      {t("roomPeople.badges.you", { defaultValue: "You" })}
                    </Badge>
                  )}
                  {showRoomMutedBadge && (
                    <Badge
                      variant="outline"
                      className="h-4 border-warning/50 bg-warning/15 px-1.5 py-0 text-[10px] font-medium text-foreground"
                    >
                      {t("roomPeople.badges.muted", { defaultValue: "Muted" })}
                    </Badge>
                  )}
                  {showSpaceRestrictedBadge && (
                    <Badge
                      variant="outline"
                      className="h-4 border-warning/50 bg-warning/15 px-1.5 py-0 text-[10px] font-medium text-foreground"
                    >
                      {t("roomPeople.badges.restricted", { defaultValue: "Restricted" })}
                    </Badge>
                  )}
                </>
              )}
            />
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isPending && (
              <Loader2
                aria-label={t("common.actions.saving", { defaultValue: "Saving..." })}
                className="size-3.5 animate-spin text-muted-foreground"
              />
            )}
            <MemberRolePill
              clientId={clientId}
              person={person}
              kind={kind}
              resolvedTag={resolvedTag}
              currentLevel={currentLevel}
              isCreator={isCreator}
              isMuted={isMuted}
              editable={editable}
              disabled={isPending}
              choices={choices}
              lockReason={lockReason}
              showLockTooltip={showLockTooltip}
              onSelectRole={(choice) => onSelectRole(member, choice)}
            />
            <DropdownMenu>
              <SimpleTooltip content={t("roomPeople.actions.memberActions", { defaultValue: "Member actions" })}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={isPending}
                    data-slot="member-actions-trigger"
                    aria-label={t("roomPeople.actions.memberActionsFor", {
                      defaultValue: "Actions for {{person}}",
                      person,
                    })}
                    className="text-muted-foreground"
                  >
                    <MoreHorizontal aria-hidden="true" className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
              </SimpleTooltip>
              <DropdownMenuContent align="end" className="w-52">
                {renderMenuItems("dropdown")}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        {renderMenuItems("context")}
      </ContextMenuContent>
    </ContextMenu>
  );
}
