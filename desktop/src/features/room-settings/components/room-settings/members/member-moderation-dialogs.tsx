import type { RoomPowerLevelState } from "@/core/types";
import { MemberBulkDialogs } from "./member-bulk-dialogs";
import { MemberSingleDialogs } from "./member-single-dialogs";
import type { BulkProgressState, ModerationDialogState, RoleChoiceOption } from "./types";

export interface MemberModerationDialogsProps {
  dialog: ModerationDialogState;
  clientId: string;
  name: string;
  kind: "room" | "space";
  levels: RoomPowerLevelState | null;
  isAnnouncement: boolean;
  bulkRoleChoices: readonly RoleChoiceOption[];
  pending: boolean;
  progress: BulkProgressState | null;
  error: string | null;
  onClose: () => void;
  onConfirmEqualPromotion: (userId: string, person: string, level: number, roleName: string) => Promise<void>;
  onConfirmMuteElevated: (userId: string, person: string) => Promise<void>;
  onConfirmUnmuteAnnouncement: (userId: string, person: string) => Promise<void>;
  onConfirmKick: (userId: string, person: string, reason: string | null, isInviteRevoke: boolean) => Promise<void>;
  onConfirmBan: (userId: string, person: string, reason: string | null) => Promise<void>;
  onConfirmUnban: (userId: string, person: string) => Promise<void>;
  onConfirmBulkRole: (userIds: string[], level: number, roleName: string) => Promise<void>;
  onConfirmBulkMute: (userIds: string[]) => Promise<void>;
  onConfirmBulkUnmute: (userIds: string[]) => Promise<void>;
  onConfirmBulkKick: (userIds: string[], reason: string | null, isInviteRevoke: boolean) => Promise<void>;
  onConfirmBulkBan: (userIds: string[], reason: string | null) => Promise<void>;
  onConfirmBulkUnban: (userIds: string[]) => Promise<void>;
  onRestoreFocus?: (event: Event) => void;
}

export function MemberModerationDialogs({
  dialog,
  clientId,
  name,
  kind,
  levels,
  isAnnouncement,
  bulkRoleChoices,
  pending,
  progress,
  error,
  onClose,
  onConfirmEqualPromotion,
  onConfirmMuteElevated,
  onConfirmUnmuteAnnouncement,
  onConfirmKick,
  onConfirmBan,
  onConfirmUnban,
  onConfirmBulkRole,
  onConfirmBulkMute,
  onConfirmBulkUnmute,
  onConfirmBulkKick,
  onConfirmBulkBan,
  onConfirmBulkUnban,
  onRestoreFocus,
}: MemberModerationDialogsProps) {
  if (!dialog) return null;

  if (
    dialog.kind === "promote-equal"
    || dialog.kind === "mute-elevated"
    || dialog.kind === "unmute-announcement"
    || dialog.kind === "kick"
    || dialog.kind === "ban"
    || dialog.kind === "unban"
  ) {
    return (
      <MemberSingleDialogs
        dialog={dialog}
        clientId={clientId}
        name={name}
        kind={kind}
        pending={pending}
        error={error}
        onClose={onClose}
        onConfirmEqualPromotion={onConfirmEqualPromotion}
        onConfirmMuteElevated={onConfirmMuteElevated}
        onConfirmUnmuteAnnouncement={onConfirmUnmuteAnnouncement}
        onConfirmKick={onConfirmKick}
        onConfirmBan={onConfirmBan}
        onConfirmUnban={onConfirmUnban}
        onRestoreFocus={onRestoreFocus}
      />
    );
  }

  return (
    <MemberBulkDialogs
      dialog={dialog}
      clientId={clientId}
      name={name}
      kind={kind}
      levels={levels}
      isAnnouncement={isAnnouncement}
      bulkRoleChoices={bulkRoleChoices}
      pending={pending}
      progress={progress}
      error={error}
      onClose={onClose}
      onConfirmBulkRole={onConfirmBulkRole}
      onConfirmBulkMute={onConfirmBulkMute}
      onConfirmBulkUnmute={onConfirmBulkUnmute}
      onConfirmBulkKick={onConfirmBulkKick}
      onConfirmBulkBan={onConfirmBulkBan}
      onConfirmBulkUnban={onConfirmBulkUnban}
      onRestoreFocus={onRestoreFocus}
    />
  );
}
