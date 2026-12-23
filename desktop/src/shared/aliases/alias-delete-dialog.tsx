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

interface AliasDeleteDialogProps {
  alias: string | null;
  isCanonical: boolean;
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function AliasDeleteDialog({
  alias,
  isCanonical,
  busy,
  onOpenChange,
  onConfirm,
}: AliasDeleteDialogProps) {
  const { t } = useTranslation();

  const description = isCanonical
    ? t("roomSettings.aliases.deleteDialog.descriptionPrimary", {
      defaultValue: "This unpublishes the address from the room directory and clears it as the primary address.",
    })
    : t("roomSettings.aliases.deleteDialog.description", {
      defaultValue: "This unpublishes the address from the room directory.",
    });

  return (
    <AlertDialog
      open={alias !== null}
      onOpenChange={(nextOpen) => {
        if (!busy) onOpenChange(nextOpen);
      }}
    >
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle className="break-all">
            {t("roomSettings.aliases.deleteDialog.title", {
              defaultValue: 'Remove "{{alias}}"?',
              alias: alias ?? "",
            })}
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
          >
            {busy
              ? t("common.status.removing", { defaultValue: "Removing…" })
              : t("common.actions.remove", { defaultValue: "Remove" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
