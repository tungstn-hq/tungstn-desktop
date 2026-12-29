import { useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { StatusPanel } from "@/components/ui/status-panel";
import { workspaceGeneration } from "@/stores/workspace-generation";
import { SasVerificationView } from "../components/sas-verification-view";
import { useVerificationStore, verificationInteractiveState, verificationSessionKey } from "../state/verification-store";
import { canEnterRecovery, canResetIdentity } from "./setup-model";
import { RecoveryCreationStep, RecoveryInputStep, RecoverySaveStep } from "./recovery-steps";
import { IdentityResetConfirmation, IdentityResetStep } from "./identity-reset-steps";
import { useSecuritySetupStore, type SecuritySetupRequest } from "./setup-store";
import { useSecuritySetup, type SecuritySetupController } from "./use-security-setup";
import { SecurityDetails } from "./security-details";

function SetupOverview({ setup, onDetails, detailsRef }: {
  setup: SecuritySetupController;
  onDetails: () => void;
  detailsRef: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useTranslation();
  const state = setup.security;
  const ready = state?.device_verification === "verified";
  const waiting = setup.status === "checking" || setup.status === "initial_setup";
  const recoveryUnknown = !["create_key", "change_key", "recover", "verify_device", "reconnect_backup"]
    .includes(state?.recovery_setup ?? "unavailable");
  const hasNextAction = setup.status === "recovery_offer" || setup.status === "confirm_device"
    || state?.recovery_setup === "recover";
  const unfinishedRecovery = ready && (state.recovery_setup === "create_key" || state.recovery_setup === "recover");
  return (
    <div className="space-y-4">
      {waiting && !setup.loadFailed && (
        <StatusPanel>
          {t("securitySetup.preparing", { defaultValue: "Preparing access to encrypted chats. You can keep browsing while this device is being set up." })}
        </StatusPanel>
      )}
      {ready && (
        <StatusPanel variant="success">
          {t("securitySetup.deviceReadyDescription", { defaultValue: "This device is ready for encrypted chats." })}
        </StatusPanel>
      )}
      {ready && state.backup === "downloading" && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("securitySetup.restoringHistory", { defaultValue: "Older encrypted messages are still being restored in the background." })}
        </p>
      )}
      {ready && ["creating", "enabling", "resuming"].includes(state.backup) && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("securitySetup.connectingBackup", { defaultValue: "Message backup is still connecting in the background." })}
        </p>
      )}
      {setup.status === "recovery_offer" && (
        <p className="text-sm text-muted-foreground">
          {t("securitySetup.recoveryPurpose", { defaultValue: "Save this key in a password manager or another safe place so you can restore your encrypted chats if you lose your devices. Your account password cannot unlock your encrypted history." })}
        </p>
      )}
      {ready && state.recovery_setup === "recover" && <p className="text-sm text-muted-foreground">
        {t("securitySetup.recoveryNeedsKey", { defaultValue: "Use your recovery key to restore access to your encrypted chats on this device." })}
      </p>}
      {ready && state.recovery === "enabled" && (
        <p className="text-sm text-muted-foreground">
          {t("securitySetup.existingRecovery", { defaultValue: "Recovery is set up. Keep your existing saved key. Tungstn cannot display a previously created key; replacing it makes old saved copies unusable." })}
        </p>
      )}
      {state?.recovery_setup === "reconnect_backup" && (
        <StatusPanel variant="warning">
          {t("settings.security.encryption.recovery.reconnectBackup", { defaultValue: "Your message backup exists, but this device cannot access it. Set up recovery from a device that can access that backup." })}
        </StatusPanel>
      )}
      {(setup.loadFailed || setup.status === "unavailable" || (state && recoveryUnknown)) && (
        <StatusPanel variant="error">
          {t("securitySetup.checkFailed", { defaultValue: "Security options could not be checked. Check your connection and retry." })}
        </StatusPanel>
      )}
      <div className="flex flex-col items-stretch gap-2 sm:items-start">
        {setup.status === "confirm_device" && state?.can_verify_with_another_device && (
          <Button disabled={setup.busy} onClick={setup.startVerification}>
            {t("securitySetup.useAnotherDevice", { defaultValue: "Use another device" })}
          </Button>
        )}
        {canEnterRecovery(state) && state?.recovery_setup === "recover" && (
          <Button variant={state.can_verify_with_another_device ? "outline" : "default"} disabled={setup.busy} onClick={setup.openRecovery}>
            {t("securitySetup.useRecovery", { defaultValue: "Use recovery key" })}
          </Button>
        )}
        {setup.status === "recovery_offer" && (
          <Button disabled={setup.busy} onClick={() => setup.openCreation()}>
            {t("auth.logout.saveRecovery", { defaultValue: "Save recovery key" })}
          </Button>
        )}
        {setup.status === "confirm_device" && (
          <Button variant="outline" disabled={setup.busy} onClick={setup.showLostDevices}>
            {t("securitySetup.lostDevices", { defaultValue: "I can't access my other devices" })}
          </Button>
        )}
        {ready && state.recovery_setup === "change_key" && (
          <Button variant="outline" onClick={() => setup.openCreation(true)}>
            {t("settings.security.recovery.change.submit", { defaultValue: "Replace recovery key" })}
          </Button>
        )}
        {(waiting || setup.loadFailed || recoveryUnknown || setup.status === "unavailable") && (
          <Button variant="outline" disabled={setup.checking || setup.busy} onClick={() => { void setup.refresh(); }}>
            {t("common.actions.retry", { defaultValue: "Retry" })}
          </Button>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t border-border pt-4">
        <Button ref={detailsRef} variant="ghost" disabled={setup.busy} onClick={onDetails}>
          {t("securitySetup.details", { defaultValue: "Security details" })}
        </Button>
        <Button variant={hasNextAction ? "outline" : "default"} disabled={setup.busy} onClick={setup.close}>
          {unfinishedRecovery ? t("securitySetup.later", { defaultValue: "Later" })
            : ready ? t("common.actions.done", { defaultValue: "Done" })
              : t("securitySetup.keepBrowsing", { defaultValue: "Keep browsing" })}
        </Button>
      </div>
    </div>
  );
}

function SetupVerification({ setup }: { setup: SecuritySetupController }) {
  const { t } = useTranslation();
  const session = setup.session;
  const actionKey = session ? verificationSessionKey(session.client_id, session.flow) : "";
  const pending = useVerificationStore((state) => state.pendingActions[actionKey] ?? false);
  const error = useVerificationStore((state) => state.actionErrors[actionKey]);
  const interactive = verificationInteractiveState(session);
  return (
    <div className="space-y-4">
      {!session && setup.verificationRestoring && <StatusPanel>
        {t("securitySetup.restoringVerification", { defaultValue: "Restoring device confirmation…" })}
      </StatusPanel>}
      {!session && !setup.verificationRestoring && <StatusPanel variant="error" action={
        <Button variant="outline" disabled={setup.busy} onClick={setup.restoreVerification}>
          {t("common.actions.retry", { defaultValue: "Retry" })}
        </Button>
      }>{t("securitySetup.verificationRestoreFailed", { defaultValue: "Device confirmation could not be loaded. Retry, or go back to use another way to confirm this device." })}</StatusPanel>}
      {interactive && session && (
        <SasVerificationView state={interactive} actionsDisabled={pending || setup.busy}
          waitingFor={session.other_device_id ?? session.flow.other_user_id}
          onCancel={null}
          onConfirm={setup.confirmVerification}
          onMismatch={setup.mismatchVerification} />
      )}
      {session && ["cancelled", "expired", "failed"].includes(session.state.phase) && (
        <StatusPanel variant="error">
          {t("securitySetup.confirmationEnded", { defaultValue: "Device confirmation did not finish. Go back to try again or use your recovery key." })}
        </StatusPanel>
      )}
      {error && <StatusPanel variant="error">{t("securitySetup.verificationUpdateFailed", { defaultValue: "Could not update device confirmation. Try again." })}</StatusPanel>}
      <Button variant="outline" disabled={pending || setup.busy} onClick={setup.showLostDevices}>
        {t("securitySetup.lostDevices", { defaultValue: "I can't access my other devices" })}
      </Button>
      <Button variant="outline" disabled={pending || setup.busy} onClick={setup.back}>{t("common.actions.back", { defaultValue: "Back" })}</Button>
    </div>
  );
}

export function SecuritySetupDialog({ request }: {
  request: SecuritySetupRequest;
}) {
  const { t } = useTranslation();
  const setup = useSecuritySetup(request);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const detailsRef = useRef<HTMLButtonElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const returningFromDetails = useRef(false);
  const visibleScreen = detailsOpen ? "details" : setup.screen;
  const visibleResetStage = detailsOpen ? null : setup.reset.stage;
  // Step navigation announces the new task; background progress leaves focus alone.
  useEffect(() => {
    if (returningFromDetails.current) {
      returningFromDetails.current = false;
      (detailsRef.current ?? titleRef.current)?.focus();
    } else {
      titleRef.current?.focus();
    }
  }, [visibleScreen, visibleResetStage]);
  if (setup.hidden) return null;

  const restoreFocus = (event: Event) => {
    event.preventDefault();
    if (useSecuritySetupStore.getState().request === request) return;
    if (request.generation === workspaceGeneration() && request.opener?.isConnected) request.opener.focus();
  };
  const leaveKey = setup.screen === "leave_key";
  if (setup.screen === "identity_reset" && setup.reset.stage === "confirm") {
    return <IdentityResetConfirmation reset={setup.reset} onCloseAutoFocus={restoreFocus} />;
  }
  if (leaveKey || (setup.screen === "create_key" && setup.replacing)) {
    return (
      <AlertDialog open onOpenChange={(open) => { if (!open && !setup.busy) setup.back(); }}>
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto motion-reduce:animate-none" onCloseAutoFocus={restoreFocus}
          onEscapeKeyDown={(event) => { if (setup.busy) event.preventDefault(); }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{leaveKey
              ? t("securitySetup.leaveKeyTitle", { defaultValue: "Close without saving this key?" })
              : t("settings.security.recovery.change.title", { defaultValue: "Change recovery key" })}</AlertDialogTitle>
            <AlertDialogDescription>{leaveKey
              ? t("securitySetup.leaveKeyDescription", { defaultValue: "Recovery is already set up. Tungstn cannot show this key again after you close. If you have not saved it, you will need to explicitly replace it later." })
              : t("securitySetup.replaceKitWarning", { defaultValue: "This replaces your current recovery key. The old key will stop working. Previous emergency kits will no longer restore the current setup. Save a new kit after replacement." })}</AlertDialogDescription>
          </AlertDialogHeader>
          {setup.error && <StatusPanel variant="error">{setup.error}</StatusPanel>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={setup.busy} onClick={(event) => { event.preventDefault(); setup.back(); }}>
              {leaveKey ? t("securitySetup.showKey", { defaultValue: "Show key" }) : t("common.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={setup.busy} onClick={(event) => {
              event.preventDefault();
              if (leaveKey) setup.finish(); else setup.createKey();
            }}>
              {leaveKey ? t("securitySetup.closeWithoutSaving", { defaultValue: "Close without saving" }) : t("settings.security.recovery.change.submit", { defaultValue: "Replace recovery key" })}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  let title: string = t("securitySetup.checkTitle", { defaultValue: "Checking this device" });
  let description: string = t("securitySetup.checkDescription", { defaultValue: "Check access to your encrypted chats and choose how to keep them recoverable." });
  if (setup.status === "initial_setup") title = t("securitySetup.initialTitle", { defaultValue: "Setting up this device" });
  if (setup.status === "confirm_device" || setup.screen === "verification" || setup.screen === "lost_devices") {
    title = t("securitySetup.confirmTitle", { defaultValue: "Confirm this device" });
    description = t("securitySetup.confirmDescription", { defaultValue: "Use another signed-in device or your recovery key to access your encrypted chats." });
  }
  if (setup.status === "ready") title = t("securitySetup.readyTitle", { defaultValue: "This device is ready" });
  if (setup.status === "recovery_offer" || ["create_key", "show_key", "confirm_key"].includes(setup.screen)) {
    title = t("auth.logout.saveRecovery", { defaultValue: "Save recovery key" });
    description = t("securitySetup.saveDescription", { defaultValue: "Keep access to your encrypted chats if you lose your devices." });
  }
  if (setup.screen === "recovery_input") {
    title = t("securitySetup.useRecovery", { defaultValue: "Use recovery key" });
    description = t("settings.security.recovery.enter.description", { defaultValue: "Use the recovery key you saved when encrypted recovery was set up." });
  }
  if (setup.screen === "identity_reset") {
    title = t("settings.security.identityReset.title", { defaultValue: "Reset encrypted identity" });
    description = t("securitySetup.reset.description", { defaultValue: "Review the consequences and any account approval required to replace your encrypted identity." });
  }
  if (detailsOpen) {
    title = t("securitySetup.details", { defaultValue: "Security details" });
    description = t("securitySetup.detailsDescription", { defaultValue: "Device access, recovery and message backup are separate. You can return to setup without changing anything." });
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) setup.close(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto motion-reduce:animate-none [&_button:not([data-slot=dialog-close])]:h-auto [&_button:not([data-slot=dialog-close])]:min-h-9 [&_button:not([data-slot=dialog-close])]:whitespace-normal"
        onCloseAutoFocus={restoreFocus} onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => { if (setup.busy) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1} className="pr-8 outline-none">{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {detailsOpen && (
          <div className="space-y-4">
            <SecurityDetails clientId={request.clientId} state={setup.security} checking={setup.checking} loadFailed={setup.loadFailed} onRetry={() => { void setup.refresh(); }} />
            <div className="flex justify-end"><Button variant="outline" onClick={() => {
              returningFromDetails.current = true;
              setDetailsOpen(false);
            }}>{t("common.actions.back", { defaultValue: "Back" })}</Button></div>
          </div>
        )}
        {!detailsOpen && (
          <div className="space-y-4">
            {setup.screen === "overview" && <SetupOverview setup={setup} detailsRef={detailsRef} onDetails={() => setDetailsOpen(true)} />}
            {setup.screen === "recovery_input" && <RecoveryInputStep setup={setup} />}
            {setup.screen === "create_key" && <RecoveryCreationStep setup={setup} />}
            {(setup.screen === "show_key" || setup.screen === "confirm_key") && <RecoverySaveStep setup={setup} />}
            {setup.screen === "verification" && <SetupVerification setup={setup} />}
            {setup.screen === "identity_reset" && <IdentityResetStep reset={setup.reset} />}
            {setup.screen === "lost_devices" && (
              <div className="space-y-4">
                <p className="text-sm text-muted-foreground">{t("securitySetup.lostDeviceOptions", { defaultValue: "Look for your recovery key in your password manager or emergency kit. You can use it even when your other devices are offline. Go back if you regain access to another signed-in device." })}</p>
                <div className="flex flex-wrap gap-2">
                  {canEnterRecovery(setup.security) && <Button disabled={setup.busy || setup.checking} onClick={setup.openRecovery}>{t("securitySetup.useRecovery", { defaultValue: "Use recovery key" })}</Button>}
                  {canResetIdentity(setup.security) && <Button variant="outline" disabled={setup.busy || setup.checking} onClick={setup.reviewIdentityReset}>{t("securitySetup.noRecoveryKey", { defaultValue: "I don't have my recovery key" })}</Button>}
                  {(!setup.security || setup.loadFailed || setup.security.recovery_setup === "unavailable") && <Button variant="outline" disabled={setup.busy || setup.checking} onClick={() => { void setup.refresh(); }}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>}
                  <Button variant="ghost" disabled={setup.busy} onClick={setup.back}>{t("common.actions.back", { defaultValue: "Back" })}</Button>
                </div>
                {setup.loadFailed && <StatusPanel variant="error">{t("securitySetup.checkFailed", { defaultValue: "Security options could not be checked. Check your connection and retry." })}</StatusPanel>}
              </div>
            )}
            {setup.notice && <StatusPanel variant="warning">{setup.notice}</StatusPanel>}
            {setup.busy && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />{t("securitySetup.working", { defaultValue: "Updating this device…" })}</p>}
            {setup.error && <StatusPanel id="setup-error" variant="error">{setup.error}</StatusPanel>}
            {setup.error && setup.screen === "create_key" && <Button variant="outline" onClick={() => { setup.back(); void setup.refresh(); }}>{t("securitySetup.checkOptions", { defaultValue: "Check recovery options" })}</Button>}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
