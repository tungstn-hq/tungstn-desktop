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

export interface MessageRedactionRequest {
  eventId: string;
  own: boolean;
  trigger: HTMLButtonElement;
  senderName: string;
  preview: string;
}

export function MessageDeleteDialog({
  request,
  onOpenChange,
  onConfirm,
  canConfirm = true,
  onReturnFocus,
}: {
  request: Pick<MessageRedactionRequest, "eventId" | "senderName" | "preview"> | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (eventId: string) => void;
  canConfirm?: boolean;
  onReturnFocus?: () => void;
}) {
  const { t } = useTranslation();
  const open = request !== null;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <AlertDialogContent onCloseAutoFocus={(event) => {
          if (!onReturnFocus) return;
          event.preventDefault();
          onReturnFocus();
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("timeline.message.deleteDialog.title", { defaultValue: "Delete message?" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("timeline.message.deleteDialog.description", {
                defaultValue: "This cannot be undone. The message will be removed for everyone.",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {request && (
            <div
              data-slot="message-delete-preview"
              className="w-full min-w-0 rounded-md border border-border bg-muted/40 px-3 py-2 text-left text-xs"
            >
              <div className="truncate font-medium text-foreground">{request.senderName}</div>
              <div className="truncate text-muted-foreground">{request.preview}</div>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => onOpenChange(false)}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={!canConfirm}
              onClick={() => {
                if (request && canConfirm) onConfirm(request.eventId);
              }}
              variant="destructive"
            >
              {t("common.actions.delete", { defaultValue: "Delete" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  );
}
