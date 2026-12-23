import { Ban, ShieldCheck, UserMinus, Volume2, VolumeX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type {
  MemberInfo,
  RoomModerationMember,
  RoomPowerLevelState,
  RoomPowerLevelUser,
} from "@/core/types";
import { memberEffectivePowerLevel } from "@/features/room-members";
import { isElevatedMember } from "../../../model/member-role-options";
import type { ModerationDialogState, PeopleSegment, RoleChoiceOption } from "./types";

export interface MembersBulkBarProps {
  kind: "room" | "space";
  segment: PeopleSegment;
  selectedCount: number;
  levels: RoomPowerLevelState | null;
  overrides: ReadonlyMap<string, RoomPowerLevelUser>;
  canKick: boolean;
  canBan: boolean;
  bulkRoleChoices: readonly RoleChoiceOption[];
  selectedMembers: MemberInfo[];
  selectedMutableMembers: MemberInfo[];
  selectedInvites: MemberInfo[];
  selectedMuted: RoomModerationMember[];
  selectedBanned: RoomModerationMember[];
  onOpenDialog: (dialog: ModerationDialogState) => void;
  onClearSelection: () => void;
}

export function MembersBulkBar({
  kind,
  segment,
  selectedCount,
  levels,
  overrides,
  canKick,
  canBan,
  bulkRoleChoices,
  selectedMembers,
  selectedMutableMembers,
  selectedInvites,
  selectedMuted,
  selectedBanned,
  onOpenDialog,
  onClearSelection,
}: MembersBulkBarProps) {
  const { t } = useTranslation();

  if (selectedCount === 0) return null;

  return (
    <div
      data-slot="members-bulk-bar"
      className="sticky bottom-0 flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/85 px-4 py-2.5 backdrop-blur-xs"
    >
      <span className="text-xs font-medium text-foreground tabular-nums">
        {t("roomPeople.bulk.selectedCount", {
          defaultValue: "{{count}} selected",
          count: selectedCount,
        })}
      </span>
      <div className="flex flex-wrap items-center gap-1.5">
        {segment === "members" && levels?.can_edit && bulkRoleChoices.length > 0 && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onOpenDialog({ kind: "bulk-role", members: selectedMembers })}
          >
            <ShieldCheck aria-hidden="true" className="size-3.5" />
            {t("roomPeople.bulk.actions.changeRole", { defaultValue: "Change role" })}
          </Button>
        )}
        {segment === "members" && kind === "room" && selectedMutableMembers.length > 0 && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              const elevatedCount = selectedMutableMembers.filter((member) => {
                const explicit = overrides.get(member.user_id);
                const effective = memberEffectivePowerLevel(member, levels);
                const current = explicit?.power_level ?? effective.level ?? levels?.defaults.users_default ?? 0;
                return isElevatedMember(current, levels);
              }).length;
              onOpenDialog({
                kind: "bulk-mute",
                members: selectedMutableMembers,
                elevatedCount,
              });
            }}
          >
            <VolumeX aria-hidden="true" className="size-3.5" />
            {t("roomPeople.bulk.actions.mute", { defaultValue: "Mute" })}
          </Button>
        )}
        {segment === "members" && canKick && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onOpenDialog({ kind: "bulk-kick", members: selectedMembers })}
          >
            <UserMinus aria-hidden="true" className="size-3.5" />
            {t("roomPeople.bulk.actions.remove", { defaultValue: "Remove" })}
          </Button>
        )}
        {segment === "members" && canBan && (
          <Button
            type="button"
            size="xs"
            variant="destructive"
            onClick={() => onOpenDialog({ kind: "bulk-ban", members: selectedMembers })}
          >
            <Ban aria-hidden="true" className="size-3.5" />
            {t("roomPeople.bulk.actions.ban", { defaultValue: "Ban" })}
          </Button>
        )}

        {segment === "invited" && canKick && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onOpenDialog({
              kind: "bulk-kick",
              members: selectedInvites,
              isInviteRevoke: true,
            })}
          >
            <UserMinus aria-hidden="true" className="size-3.5" />
            {t("roomPeople.bulk.actions.revokeInvites", { defaultValue: "Revoke invites" })}
          </Button>
        )}
        {segment === "invited" && canBan && (
          <Button
            type="button"
            size="xs"
            variant="destructive"
            onClick={() => onOpenDialog({ kind: "bulk-ban", members: selectedInvites, isInvite: true })}
          >
            <Ban aria-hidden="true" className="size-3.5" />
            {t("roomPeople.bulk.actions.ban", { defaultValue: "Ban" })}
          </Button>
        )}

        {segment === "muted" && selectedMuted.length > 0 && (
          <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => onOpenDialog({ kind: "bulk-unmute", members: selectedMuted })}
          >
            <Volume2 aria-hidden="true" className="size-3.5" />
            {kind === "space"
              ? t("roomPeople.bulk.actions.restore", { defaultValue: "Restore" })
              : t("roomPeople.bulk.actions.unmute", { defaultValue: "Unmute" })}
          </Button>
        )}

        {segment === "banned" && selectedBanned.length > 0 && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onOpenDialog({ kind: "bulk-unban", members: selectedBanned })}
          >
            {t("roomPeople.bulk.actions.unban", { defaultValue: "Unban" })}
          </Button>
        )}

        <Button type="button" size="xs" variant="ghost" onClick={onClearSelection}>
          {t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
      </div>
    </div>
  );
}
