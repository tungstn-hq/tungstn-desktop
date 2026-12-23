import { useRef } from "react";
import {
  Ban,
  Copy,
  Loader2,
  MoreHorizontal,
  RotateCcw,
  UserMinus,
  UserRound,
  Volume2,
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
import type { MemberInfo, RoomModerationMember } from "@/core/types";
import { cn } from "@/lib/utils";
import { bannedMemberSummary, memberDisplayName } from "../../../model/member-role-options";
import { MemberIdentityBlock, RowSelectionCheckbox } from "./member-row-primitives";

export interface InvitedMemberRowProps {
  member: MemberInfo;
  clientId: string;
  kind: "room" | "space";
  isPending: boolean;
  canRevoke: boolean;
  canBanTarget: boolean;
  highlightQuery: string;
  selectMode: boolean;
  selected: boolean;
  onToggleSelect: (userId: string, shiftKey: boolean) => void;
  onInspectProfile: (member: MemberInfo, anchorRect: DOMRect) => void;
  onCopyMxid: (userId: string) => void;
  onRevokeInvite: (member: MemberInfo) => void;
  onBan: (member: MemberInfo) => void;
  registerRowRef?: (userId: string, el: HTMLButtonElement | null) => void;
}

export function InvitedMemberRow({
  member,
  clientId,
  kind,
  isPending,
  canRevoke,
  canBanTarget,
  highlightQuery,
  selectMode,
  selected,
  onToggleSelect,
  onInspectProfile,
  onCopyMxid,
  onRevokeInvite,
  onBan,
  registerRowRef,
}: InvitedMemberRowProps) {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const person = memberDisplayName(member);
  const selectable = canRevoke || canBanTarget;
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
        {(canRevoke || canBanTarget) && (
          <>
            <Separator />
            {canRevoke && (
              <Item disabled={isPending} onSelect={() => onRevokeInvite(member)}>
                <UserMinus className="size-4" />
                {t("roomPeople.actions.revokeInvite", { defaultValue: "Revoke invite" })}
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
          data-slot="invited-member-row"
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
                <Badge variant="secondary" className="h-4 px-1.5 py-0 text-[10px] font-medium">
                  {t("roomPeople.badges.invited", { defaultValue: "Invited" })}
                </Badge>
              )}
            />
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isPending && (
              <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
            )}
            {canRevoke && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={() => onRevokeInvite(member)}
              >
                {t("roomPeople.actions.revokeInvite", { defaultValue: "Revoke invite" })}
              </Button>
            )}
            <DropdownMenu>
              <SimpleTooltip content={t("roomPeople.actions.memberActions", { defaultValue: "Member actions" })}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={isPending}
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

export interface MutedMemberRowProps {
  member: RoomModerationMember;
  clientId: string;
  kind: "room" | "space";
  isAnnouncement: boolean;
  isPending: boolean;
  canKickTarget: boolean;
  canBanTarget: boolean;
  highlightQuery: string;
  selectMode: boolean;
  selected: boolean;
  onToggleSelect: (userId: string, shiftKey: boolean) => void;
  onInspectProfile: (userId: string, anchorRect: DOMRect) => void;
  onCopyMxid: (userId: string) => void;
  onUnmute: (userId: string, person: string) => void;
  onKick?: () => void;
  onBan?: () => void;
  registerRowRef?: (userId: string, el: HTMLButtonElement | null) => void;
}

export function MutedMemberRow({
  member,
  clientId,
  kind,
  isAnnouncement,
  isPending,
  canKickTarget,
  canBanTarget,
  highlightQuery,
  selectMode,
  selected,
  onToggleSelect,
  onInspectProfile,
  onCopyMxid,
  onUnmute,
  onKick,
  onBan,
  registerRowRef,
}: MutedMemberRowProps) {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const person = memberDisplayName(member);

  let description: string;
  if (kind === "space") {
    description = t("roomPeople.muted.spaceSubtext", {
      defaultValue: "Restricted from sending events in this space",
    });
  } else if (isAnnouncement) {
    description = t("roomPeople.muted.announcementSubtext", {
      defaultValue: "Cannot send messages in this room · Unmuting grants permission to send messages",
    });
  } else {
    description = t("roomPeople.muted.roomSubtext", {
      defaultValue: "Cannot send messages in this room",
    });
  }

  const unmuteLabel = kind === "space"
    ? t("roomPeople.actions.restoreMember", { defaultValue: "Restore" })
    : t("roomPeople.actions.unmute", { defaultValue: "Unmute" });

  const inspectFromRow = () => {
    const rect = rowRef.current?.getBoundingClientRect();
    if (rect) onInspectProfile(member.user_id, rect);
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
        {(member.can_unmute || (canKickTarget && onKick) || (canBanTarget && onBan)) && (
          <>
            <Separator />
            {member.can_unmute && (
              <Item disabled={isPending} onSelect={() => onUnmute(member.user_id, person)}>
                <Volume2 className="size-4" />
                {unmuteLabel}
              </Item>
            )}
            {canKickTarget && onKick && (
              <Item disabled={isPending} onSelect={onKick}>
                <UserMinus className="size-4" />
                {kind === "space"
                  ? t("roomPeople.actions.removeFromSpace", { defaultValue: "Remove from space" })
                  : t("roomPeople.actions.removeFromRoom", { defaultValue: "Remove from room" })}
              </Item>
            )}
            {canBanTarget && onBan && (
              <Item variant="destructive" disabled={isPending} onSelect={onBan}>
                <Ban className="size-4" />
                {kind === "space"
                  ? t("roomPeople.actions.banFromSpace", { defaultValue: "Ban from space" })
                  : t("roomPeople.actions.banFromRoom", { defaultValue: "Ban from room" })}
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
          data-slot="muted-member-row"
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
                selectable={member.can_unmute}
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
              onInspectProfile={(rect) => onInspectProfile(member.user_id, rect)}
              onCopyMxid={() => onCopyMxid(member.user_id)}
              subtext={(
                <span className="mt-0.5 block text-xs text-muted-foreground">{description}</span>
              )}
            />
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isPending && (
              <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
            )}
            {member.can_unmute && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isPending}
                onClick={() => onUnmute(member.user_id, person)}
              >
                <Volume2 className="size-3.5" />
                {unmuteLabel}
              </Button>
            )}
            <DropdownMenu>
              <SimpleTooltip content={t("roomPeople.actions.memberActions", { defaultValue: "Member actions" })}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={isPending}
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

export interface BannedMemberRowProps {
  member: RoomModerationMember;
  clientId: string;
  isPending: boolean;
  highlightQuery: string;
  selectMode: boolean;
  selected: boolean;
  onToggleSelect: (userId: string, shiftKey: boolean) => void;
  onInspectProfile: (userId: string, anchorRect: DOMRect) => void;
  onCopyMxid: (userId: string) => void;
  onUnban: (member: RoomModerationMember) => void;
  registerRowRef?: (userId: string, el: HTMLButtonElement | null) => void;
}

export function BannedMemberRow({
  member,
  clientId,
  isPending,
  highlightQuery,
  selectMode,
  selected,
  onToggleSelect,
  onInspectProfile,
  onCopyMxid,
  onUnban,
  registerRowRef,
}: BannedMemberRowProps) {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const person = memberDisplayName(member);
  const details = bannedMemberSummary(t, member);

  const inspectFromRow = () => {
    const rect = rowRef.current?.getBoundingClientRect();
    if (rect) onInspectProfile(member.user_id, rect);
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
        {member.can_unban && (
          <>
            <Separator />
            <Item disabled={isPending} onSelect={() => onUnban(member)}>
              <RotateCcw className="size-4" />
              {t("roomPeople.actions.unban", { defaultValue: "Unban" })}
            </Item>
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
          data-slot="banned-member-row"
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
                selectable={member.can_unban}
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
              onInspectProfile={(rect) => onInspectProfile(member.user_id, rect)}
              onCopyMxid={() => onCopyMxid(member.user_id)}
              subtext={details ? (
                <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
                  {details}
                </span>
              ) : undefined}
            />
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isPending && (
              <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
            )}
            {member.can_unban && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={isPending}
                onClick={() => onUnban(member)}
              >
                <RotateCcw className="size-3.5" />
                {t("roomPeople.actions.unban", { defaultValue: "Unban" })}
              </Button>
            )}
            <DropdownMenu>
              <SimpleTooltip content={t("roomPeople.actions.memberActions", { defaultValue: "Member actions" })}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={isPending}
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
