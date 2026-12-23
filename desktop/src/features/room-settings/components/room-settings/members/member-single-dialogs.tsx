import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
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
import { Avatar } from "@/components/ui/avatar";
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
import { colorFor } from "@/shared/user-presentation";
import { bannedMemberSummary, memberDisplayName } from "../../../model/member-role-options";
import type { ModerationDialogState } from "./types";

export type SingleModerationDialogState = Extract<
  Exclude<ModerationDialogState, null>,
  { kind: "promote-equal" | "mute-elevated" | "unmute-announcement" | "kick" | "ban" | "unban" }
>;

function TargetIdentityCard({
  clientId,
  userId,
  displayName,
  avatarUrl,
  subtitle,
}: {
  clientId: string;
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
  subtitle?: string | null;
}) {
  const person = memberDisplayName({ display_name: displayName, user_id: userId });
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-lg border border-border/70 bg-muted/35 px-3 py-2.5">
      <Avatar
        clientId={clientId}
        userId={userId}
        src={avatarUrl}
        fallback={person}
        fallbackColor={colorFor(userId)}
        alt={person}
        size="md"
        className="shrink-0"
      />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-foreground">{person}</p>
        <p className="truncate text-xs text-muted-foreground" data-testid="dialog-target-mxid">
          {userId}
        </p>
        {subtitle && (
          <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{subtitle}</p>
        )}
      </div>
    </div>
  );
}

export interface MemberSingleDialogsProps {
  dialog: SingleModerationDialogState;
  clientId: string;
  name: string;
  kind: "room" | "space";
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onConfirmEqualPromotion: (userId: string, person: string, level: number, roleName: string) => Promise<void>;
  onConfirmMuteElevated: (userId: string, person: string) => Promise<void>;
  onConfirmUnmuteAnnouncement: (userId: string, person: string) => Promise<void>;
  onConfirmKick: (userId: string, person: string, reason: string | null, isInviteRevoke: boolean) => Promise<void>;
  onConfirmBan: (userId: string, person: string, reason: string | null) => Promise<void>;
  onConfirmUnban: (userId: string, person: string) => Promise<void>;
  onRestoreFocus?: (event: Event) => void;
}

export function MemberSingleDialogs({
  dialog,
  clientId,
  name,
  kind,
  pending,
  error,
  onClose,
  onConfirmEqualPromotion,
  onConfirmMuteElevated,
  onConfirmUnmuteAnnouncement,
  onConfirmKick,
  onConfirmBan,
  onConfirmUnban,
  onRestoreFocus,
}: MemberSingleDialogsProps) {
  const { t } = useTranslation();
  const [reason, setReason] = useState("");

  useEffect(() => {
    setReason("");
  }, [dialog]);

  const handleOpenChange = (open: boolean) => {
    if (!open && !pending) onClose();
  };

  const errorBanner = error ? (
    <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive wrap-anywhere">
      {error}
    </p>
  ) : null;

  const reasonPlaceholder = kind === "space"
    ? t("roomPeople.moderation.spaceReasonPlaceholder", {
        defaultValue: "Add a note visible to space moderators",
      })
    : t("roomPeople.moderation.reasonPlaceholder", {
        defaultValue: "Add a note visible to room moderators",
      });

  const closeAutoFocusHandler = onRestoreFocus;

  if (dialog.kind === "promote-equal") {
    const person = memberDisplayName(dialog.member);
    return (
      <AlertDialog open onOpenChange={handleOpenChange}>
        <AlertDialogContent onCloseAutoFocus={closeAutoFocusHandler}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("roomPeople.promoteEqualTitle", {
                defaultValue: "Promote {{person}} to your level?",
                person,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("roomPeople.promoteEqualWarning", {
                defaultValue:
                  "Giving {{person}} the {{role}} role matches your own power level. You will not be able to lower their role or remove them afterward.",
                person,
                role: dialog.nextRoleName,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <TargetIdentityCard
            clientId={clientId}
            userId={dialog.member.user_id}
            displayName={dialog.member.display_name}
            avatarUrl={dialog.member.avatar_url}
          />
          {kind === "space" && (
            <p className="text-xs text-muted-foreground">
              {t("roomPeople.spaceScopeShort", {
                defaultValue: "This applies to this space only, not individual rooms.",
              })}
            </p>
          )}
          {errorBanner}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                void onConfirmEqualPromotion(
                  dialog.member.user_id,
                  person,
                  dialog.nextLevel,
                  dialog.nextRoleName,
                );
              }}
            >
              {pending
                ? t("common.actions.saving", { defaultValue: "Saving..." })
                : t("roomPeople.applyRole", { defaultValue: "Apply role" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  if (dialog.kind === "mute-elevated") {
    const person = memberDisplayName(dialog.member);
    return (
      <AlertDialog open onOpenChange={handleOpenChange}>
        <AlertDialogContent onCloseAutoFocus={closeAutoFocusHandler}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("roomPeople.muteElevated.title", {
                defaultValue: "Mute {{person}}?",
                person,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("roomPeople.muteElevated.description", {
                defaultValue:
                  "Muting {{person}} will also remove their {{role}} role. Unmuting later will return them to a regular member.",
                person,
                role: dialog.currentRoleName,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <TargetIdentityCard
            clientId={clientId}
            userId={dialog.member.user_id}
            displayName={dialog.member.display_name}
            avatarUrl={dialog.member.avatar_url}
          />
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
                void onConfirmMuteElevated(dialog.member.user_id, person);
              }}
            >
              {pending
                ? t("roomPeople.muteElevated.muting", { defaultValue: "Muting…" })
                : t("roomPeople.muteElevated.confirm", { defaultValue: "Mute member" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  if (dialog.kind === "unmute-announcement") {
    const person = memberDisplayName({ display_name: dialog.displayName, user_id: dialog.userId });
    return (
      <AlertDialog open onOpenChange={handleOpenChange}>
        <AlertDialogContent onCloseAutoFocus={closeAutoFocusHandler}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("roomPeople.unmuteAnnouncement.title", {
                defaultValue: "Unmute {{person}}?",
                person,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("roomPeople.unmuteAnnouncement.description", {
                defaultValue:
                  "This room restricts posting by default. Unmuting {{person}} will grant them permission to send messages in {{name}}.",
                person,
                name,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <TargetIdentityCard
            clientId={clientId}
            userId={dialog.userId}
            displayName={dialog.displayName}
            avatarUrl={dialog.avatarUrl}
          />
          {errorBanner}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                void onConfirmUnmuteAnnouncement(dialog.userId, person);
              }}
            >
              {pending
                ? t("roomPeople.unmuteAnnouncement.unmuting", { defaultValue: "Unmuting…" })
                : t("roomPeople.actions.unmute", { defaultValue: "Unmute" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  if (dialog.kind === "unban") {
    const person = memberDisplayName(dialog.member);
    const details = bannedMemberSummary(t, dialog.member);
    return (
      <AlertDialog open onOpenChange={handleOpenChange}>
        <AlertDialogContent onCloseAutoFocus={closeAutoFocusHandler}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("roomPeople.unbanDialog.title", {
                defaultValue: "Unban {{person}}?",
                person,
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {kind === "space"
                ? t("roomPeople.unbanDialog.spaceDescription", {
                    defaultValue:
                      "They will be able to rejoin {{name}} if invited or allowed by access rules.",
                    name,
                  })
                : t("roomPeople.unbanDialog.roomDescription", {
                    defaultValue:
                      "They will be able to rejoin {{name}} if invited or allowed by access rules.",
                    name,
                  })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <TargetIdentityCard
            clientId={clientId}
            userId={dialog.member.user_id}
            displayName={dialog.member.display_name}
            avatarUrl={dialog.member.avatar_url}
            subtitle={details}
          />
          {errorBanner}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                void onConfirmUnban(dialog.member.user_id, person);
              }}
            >
              {pending
                ? t("roomPeople.unbanDialog.unbanning", { defaultValue: "Unbanning…" })
                : t("roomPeople.unbanDialog.confirm", { defaultValue: "Unban" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  if (dialog.kind === "kick") {
    const person = memberDisplayName(dialog.member);
    const isInviteRevoke = Boolean(dialog.isInviteRevoke);
    let title: string;
    let description: string;
    let confirmLabel: string;

    if (isInviteRevoke) {
      title = t("roomPeople.revokeInviteDialog.title", {
        defaultValue: "Revoke invite for {{person}}?",
        person,
      });
      description = t("roomPeople.revokeInviteDialog.description", {
        defaultValue:
          "They will no longer be able to accept this invitation. You can invite them again later.",
      });
      confirmLabel = t("roomPeople.revokeInviteDialog.confirm", {
        defaultValue: "Revoke invite",
      });
    } else if (kind === "space") {
      title = t("roomPeople.kickDialog.spaceTitle", {
        defaultValue: "Remove {{person}} from {{name}}?",
        person,
        name,
      });
      description = t("roomPeople.kickDialog.spaceDescription", {
        defaultValue:
          "They can rejoin if invited or allowed by access rules. This removes them from this space only — they remain in rooms they already joined unless removed there, though they won’t be able to join new space-restricted rooms.",
      });
      confirmLabel = t("roomPeople.kickDialog.confirm", { defaultValue: "Remove" });
    } else {
      title = t("roomPeople.kickDialog.roomTitle", {
        defaultValue: "Remove {{person}} from {{name}}?",
        person,
        name,
      });
      description = t("roomPeople.kickDialog.roomDescription", {
        defaultValue: "They can rejoin if invited or allowed by access rules.",
      });
      confirmLabel = t("roomPeople.kickDialog.confirm", { defaultValue: "Remove" });
    }

    return (
      <Dialog open onOpenChange={handleOpenChange}>
        <DialogContent className="sm:max-w-md" onCloseAutoFocus={closeAutoFocusHandler}>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!pending) {
                void onConfirmKick(dialog.member.user_id, person, reason.trim() || null, isInviteRevoke);
              }
            }}
          >
            <TargetIdentityCard
              clientId={clientId}
              userId={dialog.member.user_id}
              displayName={dialog.member.display_name}
              avatarUrl={dialog.member.avatar_url}
            />
            <div className="space-y-1.5">
              <Label htmlFor="moderation-kick-reason">
                {t("roomPeople.moderation.reasonLabel", { defaultValue: "Reason (optional)" })}
              </Label>
              <Input
                id="moderation-kick-reason"
                autoFocus
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                disabled={pending}
                placeholder={reasonPlaceholder}
              />
            </div>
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

  const person = memberDisplayName({ display_name: dialog.displayName, user_id: dialog.userId });
  let description: string;
  if (dialog.isInvite && kind === "space") {
    description = t("roomPeople.banDialog.spaceInviteDescription", {
      defaultValue:
        "Their pending invite will be revoked and they will be prevented from joining this space unless unbanned. This bans them from this space only — they remain in any rooms they already joined unless removed there.",
    });
  } else if (dialog.isInvite) {
    description = t("roomPeople.banDialog.roomInviteDescription", {
      defaultValue:
        "Their pending invite will be revoked and they will be prevented from joining this room unless unbanned.",
    });
  } else if (kind === "space") {
    description = t("roomPeople.banDialog.spaceDescription", {
      defaultValue:
        "They will be removed and prevented from rejoining this space unless unbanned. This bans them from this space only — they remain in rooms they already joined unless removed there, though they won’t be able to join new space-restricted rooms.",
    });
  } else {
    description = t("roomPeople.banDialog.roomDescription", {
      defaultValue: "They will be removed and prevented from rejoining this room unless unbanned.",
    });
  }

  return (
    <Dialog open onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md" onCloseAutoFocus={closeAutoFocusHandler}>
        <DialogHeader>
          <DialogTitle>
            {t("roomPeople.banDialog.title", {
              defaultValue: "Ban {{person}} from {{name}}?",
              person,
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
              void onConfirmBan(dialog.userId, person, reason.trim() || null);
            }
          }}
        >
          <TargetIdentityCard
            clientId={clientId}
            userId={dialog.userId}
            displayName={dialog.displayName}
            avatarUrl={dialog.avatarUrl}
          />
          <div className="space-y-1.5">
            <Label htmlFor="moderation-ban-reason">
              {t("roomPeople.moderation.reasonLabel", { defaultValue: "Reason (optional)" })}
            </Label>
            <Input
              id="moderation-ban-reason"
              autoFocus
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              disabled={pending}
              placeholder={reasonPlaceholder}
            />
          </div>
          {errorBanner}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="ghost" disabled={pending}>
                {t("common.actions.cancel", { defaultValue: "Cancel" })}
              </Button>
            </DialogClose>
            <Button type="submit" variant="destructive" disabled={pending}>
              {pending && <Loader2 className="size-4 animate-spin" />}
              {t("roomPeople.banDialog.confirm", { defaultValue: "Ban member" })}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
