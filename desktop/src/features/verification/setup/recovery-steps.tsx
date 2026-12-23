import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { StatusPanel } from "@/components/ui/status-panel";
import type { SecuritySetupController } from "./use-security-setup";

export function RecoveryInputStep({ setup }: { setup: SecuritySetupController }) {
  const { t } = useTranslation();
  return (
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); setup.recover(); }}>
      <div className="space-y-2">
        <Label htmlFor="setup-recovery-key">{t("settings.security.recovery.keyLabel", { defaultValue: "Recovery key" })}</Label>
        <Input id="setup-recovery-key" type="password" value={setup.input}
          onChange={(event) => setup.setInput(event.target.value)}
          autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
          autoFocus disabled={setup.busy} aria-invalid={setup.inputInvalid} aria-describedby={setup.error ? "setup-error" : undefined} />
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" type="button" disabled={setup.busy} onClick={setup.back}>
          {t("common.actions.back", { defaultValue: "Back" })}
        </Button>
        <Button type="submit" disabled={setup.busy || !setup.input.trim()}>
          {t("securitySetup.useRecovery", { defaultValue: "Use recovery key" })}
        </Button>
      </div>
    </form>
  );
}

export function RecoveryCreationStep({ setup }: { setup: SecuritySetupController }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t("securitySetup.recoveryPurpose", { defaultValue: "Save this key in a password manager or another safe place so you can restore your encrypted chats if you lose your devices. Your account password cannot unlock your encrypted history." })}
      </p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" disabled={setup.busy} onClick={setup.back}>
          {t("common.actions.back", { defaultValue: "Back" })}
        </Button>
        <Button disabled={setup.busy} onClick={setup.createKey}>
          {t("settings.security.recovery.enable.submit", { defaultValue: "Create recovery key" })}
        </Button>
      </div>
    </div>
  );
}

export function RecoverySaveStep({ setup }: { setup: SecuritySetupController }) {
  const { t } = useTranslation();
  const normalize = (value: string) => value.replace(/\s+/g, "");
  const matches = Boolean(setup.key && normalize(setup.key) === normalize(setup.confirmation));
  const confirming = setup.screen === "confirm_key";
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t("securitySetup.keyCreated", { defaultValue: "Recovery is now set up. Keep this key somewhere safe; closing this view does not undo setup, and Tungstn cannot show this key again later." })}
      </p>
      {!confirming && (
        <div className="space-y-2">
          <Label htmlFor="new-recovery-key">{t("settings.security.recovery.keyLabel", { defaultValue: "Recovery key" })}</Label>
          <Textarea id="new-recovery-key" readOnly value={setup.key} className="min-h-24 resize-none font-mono text-sm" />
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={setup.busy} onClick={setup.copy}>
              {setup.copied ? t("common.status.copied", { defaultValue: "Copied" }) : t("common.actions.copy", { defaultValue: "Copy" })}
            </Button>
            <Button variant="outline" disabled={setup.busy || !setup.canExport} onClick={setup.downloadKit}>
              {t("securitySetup.downloadKit", { defaultValue: "Download emergency kit" })}
            </Button>
          </div>
          {!setup.canExport && <StatusPanel variant="warning">
            {t("securitySetup.exportUnavailable", { defaultValue: "Account details for this kit are unavailable. Copy the key to a password manager or another safe place instead." })}
          </StatusPanel>}
          <p className="text-xs text-muted-foreground">
            {t("securitySetup.saveGuidance", { defaultValue: "Keep the key in a password manager or another safe place you can access without this device. Copying or downloading does not confirm that you have saved a usable copy." })}
          </p>
        </div>
      )}
      {confirming && (
        <div className="space-y-2">
          <Label htmlFor="confirm-new-recovery-key">
            {t("securitySetup.confirmSavedKey", { defaultValue: "Paste your saved recovery key to confirm" })}
          </Label>
          <Input id="confirm-new-recovery-key" type="password" value={setup.confirmation}
            onChange={(event) => setup.setConfirmation(event.target.value)}
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus
            disabled={setup.busy}
            aria-invalid={Boolean(setup.confirmation && !matches)}
            aria-describedby={setup.confirmation && !matches ? "setup-key-mismatch" : undefined} />
          {setup.confirmation && !matches && (
            <StatusPanel id="setup-key-mismatch" variant="error">
              {t("settings.security.recovery.confirm.mismatch", { defaultValue: "The recovery key does not match." })}
            </StatusPanel>
          )}
        </div>
      )}
      {setup.exportNotice && <StatusPanel>{setup.exportNotice}</StatusPanel>}
      <div className="flex flex-wrap justify-end gap-2">
        {confirming && <Button variant="outline" disabled={setup.busy} onClick={setup.back}>{t("securitySetup.showKey", { defaultValue: "Show key" })}</Button>}
        {!confirming && <Button variant="ghost" disabled={setup.busy} onClick={setup.close}>{t("securitySetup.leaveKey", { defaultValue: "Close without saving…" })}</Button>}
        {confirming
          ? <Button disabled={!matches || setup.busy} onClick={setup.acknowledgeSaved}>{t("common.actions.done", { defaultValue: "Done" })}</Button>
          : <Button disabled={setup.busy} onClick={setup.confirmSaved}>{t("settings.security.recovery.save.confirm", { defaultValue: "I've saved the key" })}</Button>}
      </div>
    </div>
  );
}
