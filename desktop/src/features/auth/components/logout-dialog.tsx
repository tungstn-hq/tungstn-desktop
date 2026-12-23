import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import { getSecurityState } from "@/core/bridge/verification";
import type { SecurityState } from "@/core/types";
import { recoveryWasSaved } from "@/features/verification";
import { useClientStore } from "@/stores/client-store";
import { workspaceGeneration } from "@/stores/workspace-generation";

interface LogoutDialogProps {
  clientId: string;
  displayName: string;
  onClose: () => void;
  onReviewRecovery: (returnFocus: HTMLElement | null) => void;
  returnFocus?: HTMLElement | null;
}

/** Mounted for one deliberate logout target; closing discards the pending choice. */
export function LogoutDialog({ clientId, displayName, onClose, onReviewRecovery, returnFocus }: LogoutDialogProps) {
  const { t } = useTranslation();
  const [security, setSecurity] = useState<SecurityState | null>(null);
  const [checking, setChecking] = useState(true);
  const [checkFailed, setCheckFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [opener] = useState(() => document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const activeClientId = useClientStore((state) => state.activeClientId);

  useEffect(() => {
    let cancelled = false;
    const generation = workspaceGeneration();
    const current = () => !cancelled && generation === workspaceGeneration();
    setSecurity(null);
    setChecking(true);
    setCheckFailed(false);
    void getSecurityState(clientId).then((state) => {
      if (current()) setSecurity(state);
    }).catch(() => {
      if (current()) setCheckFailed(true);
    }).finally(() => {
      if (current()) setChecking(false);
    });
    return () => { cancelled = true; };
  }, [clientId, activeClientId, attempt]);

  const confirm = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await useClientStore.getState().logout(clientId);
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const reviewRecovery = async () => {
    setBusy(true);
    try {
      const switching = useClientStore.getState().switchAccount(clientId);
      const generation = workspaceGeneration();
      await switching;
      if (generation !== workspaceGeneration() || useClientStore.getState().activeClientId !== clientId) return;
      onClose();
      onReviewRecovery(returnFocus ?? opener);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const recoveryUnavailable = checkFailed || !security || security.recovery === "unknown";
  const saved = security ? recoveryWasSaved(clientId, security) : false;
  const recoveryMessage = saved
    ? t("auth.logout.recoverySaved", { defaultValue: "You confirmed saving the current recovery key on this desktop. Make sure you can still find it before logging out." })
    : security?.recovery === "enabled"
    ? t("auth.logout.recoveryEnabled", { defaultValue: "Recovery is set up, but this does not confirm that you saved the key. Make sure you can find it before logging out." })
    : t("auth.logout.recoveryMissing", { defaultValue: "Recovery is not ready on this device. Without a saved recovery key or another trusted device, you could lose access to your encrypted history." });

  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto motion-reduce:animate-none" onCloseAutoFocus={(event) => {
        event.preventDefault();
        const target = returnFocus ?? opener;
        if (target?.isConnected) target.focus();
      }}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("auth.logout.title", { defaultValue: "Log out of {{name}}?", name: displayName })}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("auth.logout.description", { defaultValue: "This removes this desktop session and its local encryption keys. Your other devices and account recovery stay in place. Signing in again will require confirming the new device." })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <p className="text-sm text-muted-foreground">
          {t("auth.logout.browser", { defaultValue: "If you signed in through a browser, logging out here does not sign you out of the browser or your sign-in provider." })}
        </p>
        {checking && (
          <StatusPanel>{t("auth.logout.checking", { defaultValue: "Checking recovery…" })}</StatusPanel>
        )}
        {!checking && recoveryUnavailable && (
          <StatusPanel variant="warning" action={(
            <Button variant="outline" disabled={busy} onClick={() => setAttempt((value) => value + 1)}>
              {t("common.actions.retry", { defaultValue: "Retry" })}
            </Button>
          )}>
            {t("auth.logout.recoveryUnknown", { defaultValue: "Recovery could not be checked. Make sure you have a saved recovery key or another trusted device before logging out." })}
          </StatusPanel>
        )}
        {!checking && !recoveryUnavailable && (
          <StatusPanel variant={saved ? "info" : "warning"}>
            {recoveryMessage}
          </StatusPanel>
        )}
        <Button variant="outline" className="h-auto min-h-9 whitespace-normal" disabled={busy} onClick={() => { void reviewRecovery(); }}>
          {security?.recovery_setup === "create_key"
            ? t("auth.logout.saveRecovery", { defaultValue: "Save recovery key" })
            : t("auth.logout.reviewRecovery", { defaultValue: "Review recovery options" })}
        </Button>
        {failed && (
          <StatusPanel variant="error">
            {t("auth.logout.failed", { defaultValue: "Logout could not be completed. Try again. This account has not been removed from the app." })}
          </StatusPanel>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel className="h-auto min-h-9 whitespace-normal" disabled={busy}>{t("common.actions.cancel", { defaultValue: "Cancel" })}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" className="h-auto min-h-9 whitespace-normal" disabled={busy} onClick={(event) => {
            event.preventDefault();
            void confirm();
          }}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {busy ? t("auth.status.loggingOut", { defaultValue: "Logging out..." }) :
              t("auth.logout.continue", { defaultValue: "Continue to log out" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
