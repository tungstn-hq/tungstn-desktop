import { useTranslation } from "react-i18next";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { StatusPanel } from "@/components/ui/status-panel";
import { useClientStore } from "@/stores/client-store";

/** Lives above routes so signing out of the last account cannot hide the result. */
export function LogoutCleanupNotice() {
  const { t } = useTranslation();
  const notice = useClientStore((state) => state.logoutNotices[0]);
  const dismiss = useClientStore((state) => state.dismissLogoutNotice);
  if (!notice) return null;
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) dismiss(notice); }}>
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto motion-reduce:animate-none">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("auth.logout.cleanupTitle", { defaultValue: "Signed out; cleanup needs attention" })}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("auth.logout.cleanupAccount", { defaultValue: "The desktop session for {{account}} has stopped.", account: notice.user_id || notice.client_id })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {notice.server_revocation !== "revoked" && (
          <StatusPanel variant="warning">
            {t("auth.logout.serverUnconfirmed", { defaultValue: "The server did not confirm logout. From another signed-in app, open this account's session settings and remove device {{device}}. Desktop credentials are not kept to retry server logout.", device: notice.device_id || notice.client_id })}
          </StatusPanel>
        )}
        {(notice.local_credentials !== "complete" || notice.local_store !== "complete") && (
          <StatusPanel variant="error">
            {notice.automatic_restore_blocked
              ? t("auth.logout.localIncomplete", { defaultValue: "Some local credentials or encryption files could not be confirmed removed. Automatic sign-in is blocked for this account. Check disk space and file permissions, then sign in again to retry local cleanup. Until cleanup succeeds, avoid sharing this desktop profile." })
              : t("auth.logout.localUnknown", { defaultValue: "Local cleanup could not be confirmed. Restart with the current app version and check whether this account is still listed before sharing this desktop profile." })}
          </StatusPanel>
        )}
        {notice.draftCleanupFailed && (
          <StatusPanel variant="error">
            {t("auth.logout.draftsIncomplete", { defaultValue: "Local encrypted drafts could not be removed. Check disk space and file permissions before using this desktop profile again." })}
          </StatusPanel>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel className="h-auto min-h-9 whitespace-normal">{t("common.actions.dismiss", { defaultValue: "Dismiss" })}</AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
