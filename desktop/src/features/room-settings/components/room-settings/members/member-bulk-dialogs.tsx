import { useEffect, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import type { RoomPowerLevelState } from "@/core/types";
import { PowerLevelTagIcon } from "@/features/room-members";
import { isEqualLevelPromotion, memberDisplayName } from "../../../model/member-role-options";
import type { BulkProgressState, ModerationDialogState, RoleChoiceOption } from "./types";

export type BulkModerationDialogState = Extract<
  Exclude<ModerationDialogState, null>,
  { kind: "bulk-role" | "bulk-mute" | "bulk-unmute" | "bulk-kick" | "bulk-ban" | "bulk-unban" }
>;

function BulkTargetPreview({
  targets,
}: {
  targets: ReadonlyArray<{ user_id: string; display_name: string | null }>;
}) {
  const { t } = useTranslation();
  const preview = targets.slice(0, 6);
  const remaining = targets.length - preview.length;

  return (
    <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border/70 bg-muted/35 px-3 py-2 text-xs">
      {preview.map((target) => {
        const person = memberDisplayName(target);
        const showMxid = person !== target.user_id;
        return (
          <div key={target.user_id} className="flex min-w-0 items-baseline justify-between gap-2">
            <span className="truncate font-medium text-foreground">{person}</span>
            {showMxid && (
              <span className="shrink-0 truncate text-muted-foreground">{target.user_id}</span>
            )}
          </div>
        );
      })}
      {remaining > 0 && (
        <p className="pt-0.5 text-muted-foreground">
          {t("roomPeople.bulk.andMore", {
            defaultValue: "and {{count}} more",
            count: remaining,
          })}
        </p>
      )}
    </div>
  );
}

export interface MemberBulkDialogsProps {
  dialog: BulkModerationDialogState;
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
  onConfirmBulkRole: (userIds: string[], level: number, roleName: string) => Promise<void>;
  onConfirmBulkMute: (userIds: string[]) => Promise<void>;
  onConfirmBulkUnmute: (userIds: string[]) => Promise<void>;
  onConfirmBulkKick: (userIds: string[], reason: string | null, isInviteRevoke: boolean) => Promise<void>;
  onConfirmBulkBan: (userIds: string[], reason: string | null) => Promise<void>;
  onConfirmBulkUnban: (userIds: string[]) => Promise<void>;
  onRestoreFocus?: (event: Event) => void;
}

export function MemberBulkDialogs({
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
  onConfirmBulkRole,
  onConfirmBulkMute,
  onConfirmBulkUnmute,
  onConfirmBulkKick,
  onConfirmBulkBan,
  onConfirmBulkUnban,
  onRestoreFocus,
}: MemberBulkDialogsProps) {
  const { t } = useTranslation();
  const [reason, setReason] = useState("");
  const [selectedBulkLevel, setSelectedBulkLevel] = useState<number | null>(null);

  // Initialize form state only when a new dialog instance opens — never reset on
  // background RoomUpdated refreshes that recompute `bulkRoleChoices`.
  useEffect(() => {
    setReason("");
    setSelectedBulkLevel(null);
  }, [dialog]);

  // If a background refresh removes a previously chosen role option, clear it safely.
  useEffect(() => {
    if (
      selectedBulkLevel !== null
      && !bulkRoleChoices.some((choice) => choice.level === selectedBulkLevel)
    ) {
      setSelectedBulkLevel(null);
    }
  }, [bulkRoleChoices, selectedBulkLevel]);

  const reasonPlaceholder = kind === "space"
    ? t("roomPeople.moderation.spaceReasonPlaceholder", {
        defaultValue: "Add a note visible to space moderators",
      })
    : t("roomPeople.moderation.reasonPlaceholder", {
        defaultValue: "Add a note visible to room moderators",
      });

  const handleOpenChange = (open: boolean) => {
    if (!open && !pending) onClose();
  };

  const progressBanner = pending && progress ? (
    <div
      role="status"
      className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
    >
      <Loader2 aria-hidden="true" className="size-3.5 shrink-0 animate-spin" />
      <span className="tabular-nums">{progress.label}</span>
    </div>
  ) : null;

  const errorBanner = error ? (
    <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive wrap-anywhere">
      {error}
    </p>
  ) : null;

  if (dialog.kind === "bulk-role") {
    const selectedChoice = bulkRoleChoices.find((choice) => choice.level === selectedBulkLevel) ?? null;
    const showsEqualWarning = selectedBulkLevel !== null && isEqualLevelPromotion(levels, selectedBulkLevel);
    return (
      <Dialog open onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("roomPeople.bulk.roleTitle", {
                defaultValue_one: "Change role for {{count}} person",
                defaultValue_other: "Change role for {{count}} people",
                count: dialog.members.length,
              })}
            </DialogTitle>
            <DialogDescription>
              {kind === "space"
                ? t("roomPeople.bulk.roleSpaceDescription", {
                    defaultValue: "Choose a new role in {{name}}. This applies to this space only, not individual rooms.",
                    name,
                  })
                : t("roomPeople.bulk.roleRoomDescription", {
                    defaultValue: "Choose a new role for the selected members in {{name}}.",
                    name,
                  })}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <BulkTargetPreview targets={dialog.members} />
            <RadioGroup
              value={selectedBulkLevel !== null ? String(selectedBulkLevel) : ""}
              onValueChange={(value) => setSelectedBulkLevel(Number(value))}
              disabled={pending}
            >
              {bulkRoleChoices.map((choice) => (
                <label
                  key={choice.tag.key}
                  className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-muted/50"
                >
                  <RadioGroupItem value={String(choice.level)} aria-label={choice.tag.name} />
                  <PowerLevelTagIcon
                    clientId={clientId}
                    tag={choice.tag}
                    showBuiltInFallback
                    className="size-4 shrink-0"
                  />
                  <span className="min-w-0 flex-1 truncate">{choice.tag.name}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">{choice.level}</span>
                </label>
              ))}
            </RadioGroup>
            {showsEqualWarning && selectedChoice && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
              >
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
                <span>
                  {t("roomPeople.bulk.promoteEqualWarning", {
                    defaultValue:
                      "Giving these people the {{role}} role matches your own power level. You will not be able to lower their role or remove them afterward.",
                    role: selectedChoice.tag.name,
                  })}
                </span>
              </div>
            )}
            {progressBanner}
            {errorBanner}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost" disabled={pending}>
                  {t("common.actions.cancel", { defaultValue: "Cancel" })}
                </Button>
              </DialogClose>
              <Button
                type="button"
                disabled={pending || !selectedChoice}
                onClick={() => {
                  if (selectedChoice) {
                    void onConfirmBulkRole(
                      dialog.members.map((member) => member.user_id),
                      selectedChoice.level,
                      selectedChoice.tag.name,
                    );
                  }
                }}
              >
                {pending && <Loader2 className="size-4 animate-spin" />}
                {t("roomPeople.applyRole", { defaultValue: "Apply role" })}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  if (dialog.kind === "bulk-mute") {
    return (
      <AlertDialog open onOpenChange={handleOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("roomPeople.bulk.muteTitle", {
                defaultValue_one: "Mute {{count}} person?",
                defaultValue_other: "Mute {{count}} people?",
                count: dialog.members.length,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("roomPeople.bulk.muteDescription", {
                defaultValue: "They will no longer be able to send messages in {{name}} until unmuted.",
                name,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <BulkTargetPreview targets={dialog.members} />
          {dialog.elevatedCount > 0 && (
            <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
              {t("roomPeople.bulk.muteElevatedNote", {
                defaultValue_one:
                  "Includes {{count}} elevated member whose role will also be removed. Unmuting later returns them to a regular member.",
                defaultValue_other:
                  "Includes {{count}} elevated members whose roles will also be removed. Unmuting later returns them to regular members.",
                count: dialog.elevatedCount,
              })}
            </p>
          )}
          {progressBanner}
          {errorBanner}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                void onConfirmBulkMute(dialog.members.map((member) => member.user_id));
              }}
            >
              {t("roomPeople.bulk.muteConfirm", { defaultValue: "Mute selected" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  if (dialog.kind === "bulk-unmute") {
    let description: string;
    if (kind === "space") {
      description = t("roomPeople.bulk.restoreSpaceDescription", {
        defaultValue: "Selected people will be restored to the default space member role.",
      });
    } else if (isAnnouncement) {
      description = t("roomPeople.bulk.unmuteAnnouncementDescription", {
        defaultValue:
          "This room restricts posting by default. Unmuting these members will grant them permission to send messages.",
      });
    } else {
      description = t("roomPeople.bulk.unmuteDescription", {
        defaultValue: "Selected members will be restored to the default member role.",
      });
    }

    return (
      <AlertDialog open onOpenChange={handleOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {kind === "space"
                ? t("roomPeople.bulk.restoreTitle", {
                    defaultValue_one: "Restore {{count}} restricted person?",
                    defaultValue_other: "Restore {{count}} restricted people?",
                    count: dialog.members.length,
                  })
                : t("roomPeople.bulk.unmuteTitle", {
                    defaultValue_one: "Unmute {{count}} person?",
                    defaultValue_other: "Unmute {{count}} people?",
                    count: dialog.members.length,
                  })}
            </AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
          </AlertDialogHeader>
          <BulkTargetPreview targets={dialog.members} />
          {progressBanner}
          {errorBanner}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                void onConfirmBulkUnmute(dialog.members.map((member) => member.user_id));
              }}
            >
              {kind === "space"
                ? t("roomPeople.bulk.restoreConfirm", { defaultValue: "Restore selected" })
                : t("roomPeople.bulk.unmuteConfirm", { defaultValue: "Unmute selected" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  if (dialog.kind === "bulk-kick") {
    const isInviteRevoke = Boolean(dialog.isInviteRevoke);
    let title: string;
    let description: string;
    let confirmLabel: string;

    if (isInviteRevoke) {
      title = t("roomPeople.bulk.revokeTitle", {
        defaultValue_one: "Revoke {{count}} invite?",
        defaultValue_other: "Revoke {{count}} invites?",
        count: dialog.members.length,
      });
      description = t("roomPeople.bulk.revokeDescription", {
        defaultValue: "Selected people will no longer be able to accept these invitations.",
      });
      confirmLabel = t("roomPeople.bulk.revokeConfirm", { defaultValue: "Revoke invites" });
    } else if (kind === "space") {
      title = t("roomPeople.bulk.kickSpaceTitle", {
        defaultValue_one: "Remove {{count}} person from {{name}}?",
        defaultValue_other: "Remove {{count}} people from {{name}}?",
        count: dialog.members.length,
        name,
      });
      description = t("roomPeople.bulk.kickSpaceDescription", {
        defaultValue:
          "They can rejoin if invited or allowed by access rules. This removes them from this space only — they remain in rooms they already joined unless removed there.",
      });
      confirmLabel = t("roomPeople.bulk.kickConfirm", { defaultValue: "Remove selected" });
    } else {
      title = t("roomPeople.bulk.kickRoomTitle", {
        defaultValue_one: "Remove {{count}} person from {{name}}?",
        defaultValue_other: "Remove {{count}} people from {{name}}?",
        count: dialog.members.length,
        name,
      });
      description = t("roomPeople.bulk.kickRoomDescription", {
        defaultValue: "They can rejoin if invited or allowed by access rules.",
      });
      confirmLabel = t("roomPeople.bulk.kickConfirm", { defaultValue: "Remove selected" });
    }

    return (
      <Dialog open onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-md" onCloseAutoFocus={onRestoreFocus}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!pending) {
                void onConfirmBulkKick(
                  dialog.members.map((member) => member.user_id),
                  reason.trim() || null,
                  isInviteRevoke,
                );
              }
            }}
          >
            <BulkTargetPreview targets={dialog.members} />
            <div className="space-y-1.5">
              <Label htmlFor="bulk-kick-reason">
                {t("roomPeople.moderation.reasonLabel", { defaultValue: "Reason (optional)" })}
              </Label>
              <Input
                id="bulk-kick-reason"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                disabled={pending}
                placeholder={reasonPlaceholder}
              />
            </div>
            {progressBanner}
            {errorBanner}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost" disabled={pending}>
                  {t("common.actions.cancel", { defaultValue: "Cancel" })}
                </Button>
              </DialogClose>
              <Button type="submit" variant="destructive" disabled={pending}>
                {pending && <Loader2 className="size-4 animate-spin" />}
                {confirmLabel}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    );
  }

  if (dialog.kind === "bulk-ban") {
    let description: string;
    if (dialog.isInvite && kind === "space") {
      description = t("roomPeople.bulk.banSpaceInviteDescription", {
        defaultValue:
          "Their pending invites will be revoked and they will be prevented from joining this space unless unbanned. This bans them from this space only — they remain in any rooms they already joined unless removed there.",
      });
    } else if (dialog.isInvite) {
      description = t("roomPeople.bulk.banRoomInviteDescription", {
        defaultValue:
          "Their pending invites will be revoked and they will be prevented from joining this room unless unbanned.",
      });
    } else if (kind === "space") {
      description = t("roomPeople.bulk.banSpaceDescription", {
        defaultValue:
          "Selected people will be removed and prevented from rejoining this space unless unbanned. This bans them from this space only — they remain in rooms they already joined unless removed there.",
      });
    } else {
      description = t("roomPeople.bulk.banRoomDescription", {
        defaultValue:
          "Selected people will be removed and prevented from rejoining this room unless unbanned.",
      });
    }

    return (
      <Dialog open onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-md" onCloseAutoFocus={onRestoreFocus}>
          <DialogHeader>
            <DialogTitle>
              {t("roomPeople.bulk.banTitle", {
                defaultValue_one: "Ban {{count}} person from {{name}}?",
                defaultValue_other: "Ban {{count}} people from {{name}}?",
                count: dialog.members.length,
                name,
              })}
            </DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!pending) {
                void onConfirmBulkBan(
                  dialog.members.map((member) => member.user_id),
                  reason.trim() || null,
                );
              }
            }}
          >
            <BulkTargetPreview targets={dialog.members} />
            <div className="space-y-1.5">
              <Label htmlFor="bulk-ban-reason">
                {t("roomPeople.moderation.reasonLabel", { defaultValue: "Reason (optional)" })}
              </Label>
              <Input
                id="bulk-ban-reason"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                disabled={pending}
                placeholder={reasonPlaceholder}
              />
            </div>
            {progressBanner}
            {errorBanner}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="ghost" disabled={pending}>
                  {t("common.actions.cancel", { defaultValue: "Cancel" })}
                </Button>
              </DialogClose>
              <Button type="submit" variant="destructive" disabled={pending}>
                {pending && <Loader2 className="size-4 animate-spin" />}
                {t("roomPeople.bulk.banConfirm", { defaultValue: "Ban selected" })}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <AlertDialog open onOpenChange={handleOpenChange}>
      <AlertDialogContent onCloseAutoFocus={onRestoreFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("roomPeople.bulk.unbanTitle", {
              defaultValue_one: "Unban {{count}} person?",
              defaultValue_other: "Unban {{count}} people?",
              count: dialog.members.length,
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("roomPeople.bulk.unbanDescription", {
              defaultValue: "They will be able to rejoin {{name}} if invited or allowed by access rules.",
              name,
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <BulkTargetPreview targets={dialog.members} />
        {progressBanner}
        {errorBanner}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={pending}
            onClick={(event) => {
              event.preventDefault();
              void onConfirmBulkUnban(dialog.members.map((member) => member.user_id));
            }}
          >
            {t("roomPeople.bulk.unbanConfirm", { defaultValue: "Unban selected" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
