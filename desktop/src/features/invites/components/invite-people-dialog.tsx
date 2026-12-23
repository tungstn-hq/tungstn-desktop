import { UserPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { inviteUser } from "@/core/bridge/rooms";
import { isValidMatrixUserId } from "@/features/direct-messages";

export interface InvitePeopleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clientId: string;
  roomId: string;
  targetLabel: string;
  variant?: "room" | "space";
}

export function InvitePeopleDialog({
  open,
  onOpenChange,
  clientId,
  roomId,
  targetLabel,
  variant = "room",
}: InvitePeopleDialogProps) {
  const { t } = useTranslation();
  const [userId, setUserId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setUserId("");
      setError(null);
      setBusy(false);
    }
  }, [open]);

  const trimmed = userId.trim();
  const inputIsValid = isValidMatrixUserId(trimmed);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!inputIsValid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await inviteUser(clientId, roomId, trimmed);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const title =
    variant === "space"
      ? t("invite.dialog.spaceTitle", {
          defaultValue: "Invite people to {{name}}",
          name: targetLabel,
        })
      : t("invite.dialog.roomTitle", {
          defaultValue: "Invite people to {{name}}",
          name: targetLabel,
        });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {t("invite.dialog.description", {
              defaultValue: "Enter a Matrix user ID like @user:server.com.",
            })}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="invite-user-id">
              {t("invite.dialog.userIdLabel", { defaultValue: "Matrix user ID" })}
            </Label>
            <Input
              id="invite-user-id"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder="@alice:matrix.org"
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
              disabled={busy}
            />
          </div>

          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
            <Button type="submit" disabled={!inputIsValid || busy}>
              <UserPlus className="h-4 w-4" />
              {t("invite.dialog.submit", { defaultValue: "Send invite" })}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
