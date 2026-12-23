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

export interface IgnoreUserDialogTarget {
  userId: string;
  displayName?: string | null;
}

export function IgnoreUserDialog({
  onConfirm,
  onOpenChange,
  open,
  pending = false,
  target,
}: {
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  pending?: boolean;
  target: IgnoreUserDialogTarget | null;
}) {
  const { t } = useTranslation();
  const label = target?.displayName?.trim() || target?.userId || "";

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("ignoredUsers.dialog.title", {
              defaultValue: "Ignore {{name}}?",
              name: label,
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("ignoredUsers.dialog.description", {
              defaultValue: "Future messages and invites from this user will be ignored.",
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>
            {t("common.cancel", { defaultValue: "Cancel" })}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending || !target}
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
          >
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {t("ignoredUsers.dialog.confirm", { defaultValue: "Ignore" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
