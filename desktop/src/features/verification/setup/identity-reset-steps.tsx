import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPanel } from "@/components/ui/status-panel";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { IdentityResetController } from "./use-identity-reset";

export function IdentityResetConfirmation({ reset, onCloseAutoFocus }: {
  reset: IdentityResetController;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open && !reset.busy) reset.review(); }}>
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] overflow-y-auto [&_button]:h-auto [&_button]:min-h-9 [&_button]:whitespace-normal"
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(event) => { if (reset.busy) event.preventDefault(); }}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("settings.security.identityReset.title", { defaultValue: "Reset encrypted identity" })}</AlertDialogTitle>
          <AlertDialogDescription>{t("securitySetup.reset.commitWarning", {
            defaultValue: "Starting this reset deletes the active message backup and disables recovery before your account provider may ask for approval. Cancelling authentication cannot undo those changes. Your old recovery key will not restore the replacement identity.",
          })}</AlertDialogDescription>
        </AlertDialogHeader>
        {reset.error && <StatusPanel variant="error">{reset.error}</StatusPanel>}
        {reset.busy && <p role="status" className="text-sm text-muted-foreground">{t("settings.security.identityReset.resetting", { defaultValue: "Resetting encrypted identity…" })}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={reset.busy} onClick={(event) => { event.preventDefault(); reset.review(); }}>
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={reset.busy} onClick={(event) => { event.preventDefault(); reset.begin(); }}>
            {t("settings.security.identityReset.warning.confirm", { defaultValue: "Reset encrypted identity" })}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function IdentityResetStep({ reset }: { reset: IdentityResetController }) {
  const { t } = useTranslation();
  let leaveLabel: string = t("common.actions.back", { defaultValue: "Back" });
  if (reset.stage === "complete") leaveLabel = t("securitySetup.reset.continueSetup", { defaultValue: "Continue to device setup" });
  else if (reset.stage === "auth" || reset.stage === "oauth") leaveLabel = t("common.actions.cancel", { defaultValue: "Cancel" });
  return (
    <div className="space-y-4">
      {reset.stage === "review" && (
        <>
          <p className="text-sm text-muted-foreground">{t("securitySetup.reset.lastResort", {
            defaultValue: "Only reset if you cannot use another signed-in device or your saved recovery key. Check your password manager and emergency kit first.",
          })}</p>
          <ul className="list-disc space-y-2 pl-5 text-sm text-muted-foreground">
            <li>{t("settings.security.identityReset.warning.identity", { defaultValue: "Your current verified Matrix identity will be replaced." })}</li>
            <li>{t("settings.security.identityReset.warning.backup", { defaultValue: "The active server-side message backup will be deleted and recovery disabled." })}</li>
            <li>{t("settings.security.identityReset.warning.history", { defaultValue: "Messages not available on this session or another accessible backup may become unrecoverable." })}</li>
            <li>{t("securitySetup.reset.contacts", { defaultValue: "Your contacts may see an identity change and need to verify you again." })}</li>
          </ul>
        </>
      )}
      {(reset.stage === "auth" || reset.stage === "oauth") && (
        <StatusPanel variant="warning">{t("securitySetup.reset.authConsequences", {
          defaultValue: "The reset has started. The previous backup has been deleted and recovery disabled. Cancelling now stops this authentication flow but cannot restore the previous backup or recovery setup.",
        })}</StatusPanel>
      )}
      {reset.stage === "auth" && reset.auth?.supports_password && (
        <form id="identity-reset-auth" className="space-y-2" onSubmit={(event) => { event.preventDefault(); reset.submitPassword(); }}>
          <Label htmlFor="identity-reset-password">{t("auth.fields.password", { defaultValue: "Password" })}</Label>
          <Input id="identity-reset-password" name="password" type="password" autoComplete="current-password"
            value={reset.password} onChange={(event) => reset.setPassword(event.target.value)} disabled={reset.busy}
            aria-describedby={reset.error ? "identity-reset-error" : "identity-reset-password-hint"} />
          <p id="identity-reset-password-hint" className="text-sm text-muted-foreground">{t("securitySetup.reset.passwordHint", {
            defaultValue: "Enter your account password to approve replacing your encrypted identity.",
          })}</p>
        </form>
      )}
      {reset.stage === "auth" && !reset.auth?.supports_password && (
        <StatusPanel variant="warning">{t("securitySetup.reset.unsupportedAuth", {
          defaultValue: "Your server requires an authentication method that Tungstn cannot complete here. Cancel and use another client that supports your provider to finish account recovery.",
        })}</StatusPanel>
      )}
      {reset.stage === "oauth" && reset.approvalUrl && (
        <div className="space-y-3 text-sm">
          <p>{t("settings.security.identityReset.oauth.description", { defaultValue: "Approve the reset with your account provider, then return here." })}</p>
          <Button variant="outline" asChild disabled={reset.busy}>
            <a href={reset.approvalUrl} target="_blank" rel="noreferrer">{t("settings.security.identityReset.oauth.open", { defaultValue: "Open approval page" })}</a>
          </Button>
        </div>
      )}
      {reset.stage === "complete" && (
        <StatusPanel variant="success">{t("securitySetup.reset.complete", {
          defaultValue: "Your encrypted identity has been replaced. Recovery is still disabled. Check this device's status next, then save a new recovery key when available. Previous kits cannot restore the new identity.",
        })}</StatusPanel>
      )}
      {reset.error && <StatusPanel id="identity-reset-error" variant="error">{reset.error}</StatusPanel>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant={reset.stage === "complete" ? "default" : "ghost"} disabled={reset.busy} onClick={reset.leave}>
          {leaveLabel}
        </Button>
        {reset.stage === "review" && <Button variant="destructive-outline" disabled={reset.busy} onClick={reset.confirm}>
          {t("securitySetup.reset.review", { defaultValue: "Continue to reset" })}
        </Button>}
        {reset.stage === "auth" && reset.auth?.supports_password && <Button variant="destructive" type="submit" form="identity-reset-auth" disabled={reset.busy || !reset.password}>
          {t("securitySetup.reset.approve", { defaultValue: "Approve identity reset" })}
        </Button>}
        {reset.stage === "oauth" && reset.approvalUrl && <Button variant="destructive" disabled={reset.busy} onClick={reset.continueOauth}>
          {t("securitySetup.reset.approved", { defaultValue: "I've approved the reset" })}
        </Button>}
      </div>
    </div>
  );
}
