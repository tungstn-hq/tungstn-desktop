import {
  CheckCircle2,
  KeyRound,
  Loader2,
  ChevronDown,
  Shield,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { SecurityDetails, deviceStatusDescription, recoveryStatusDescription, type SecuritySetupIntent } from "@/features/verification";
import type {
  DeviceInfo,
  SecurityState,
} from "@/core/types";
import { SettingsSectionHeader } from "@/features/settings/components/settings-section-header";
import { settings } from "@/features/settings/model/settings-registry";
import { cn } from "@/lib/utils";
import { SettingsPanel } from "@/shared/settings-shell";
import { SecuritySettingsDeviceRow } from "./security-settings-device-row";

export function SecurityPasswordPanel({
  activeClientId,
  passwordChangeSuccess,
  onChangePassword,
}: {
  activeClientId: string | null;
  passwordChangeSuccess: boolean;
  onChangePassword: () => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsPanel
      heading={(
        <SettingsSectionHeader
          setting={settings.account.accountPassword}
          description={t("settings.security.password.change.description", {
            defaultValue: "Your homeserver may sign out other sessions after the password changes.",
          })}
        />
      )}
    >
      <Button variant="outline" onClick={onChangePassword} disabled={!activeClientId}>
        <KeyRound className="h-4 w-4" />
        {t("settings.security.password.changeAccount", { defaultValue: "Change account password" })}
      </Button>
      {passwordChangeSuccess && (
        <div role="status" className="flex items-center gap-2 rounded-lg bg-success/10 px-4 py-3 text-sm text-success">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {t("settings.security.password.change.success", {
            defaultValue: "Password changed.",
          })}
        </div>
      )}
    </SettingsPanel>
  );
}

export function SecurityEncryptionPanel({
  activeClientId, securityState, loadError, loading, onSetup, onRefresh,
}: {
  activeClientId: string | null;
  securityState: SecurityState | null;
  loadError: string | null;
  loading: boolean;
  onSetup: (intent?: SecuritySetupIntent) => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  useEffect(() => { setDetailsOpen(false); }, [activeClientId]);
  const disabled = !activeClientId || loading;
  const ready = securityState?.device_verification === "verified";
  const needsConfirmation = securityState?.device_verification === "unverified"
    && securityState.cross_signing_identity_exists;
  const retry = <Button variant="outline" disabled={disabled} onClick={onRefresh}>
    {t("common.actions.retry", { defaultValue: "Retry" })}
  </Button>;
  let recoveryAction: ReactNode = null;
  switch (securityState?.recovery_setup) {
    case "create_key":
      if (ready) recoveryAction = <Button disabled={disabled} onClick={() => onSetup("save_recovery")}>
        {t("auth.logout.saveRecovery", { defaultValue: "Save recovery key" })}
      </Button>;
      break;
    case "recover":
      recoveryAction = <Button variant={needsConfirmation ? "outline" : "default"} disabled={disabled} onClick={() => onSetup("recover")}>
        {t("securitySetup.useRecovery", { defaultValue: "Use recovery key" })}
      </Button>;
      break;
    case "change_key":
      if (ready) recoveryAction = <Button variant="outline" disabled={disabled} onClick={() => onSetup()}>
        {t("settings.security.encryption.recovery.options", { defaultValue: "View recovery key options" })}
      </Button>;
      break;
    case "verify_device":
    case "reconnect_backup":
      break;
    default:
      if (securityState) recoveryAction = retry;
  }
  return (
    <SettingsPanel
      className="[&_button]:h-auto [&_button]:min-h-9 [&_button]:whitespace-normal"
      heading={<SettingsSectionHeader setting={settings.account.encryption} />}
    >
      {loading && <p role="status" className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
        <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />
        {t("securitySetup.checkTitle", { defaultValue: "Checking this device" })}
      </p>}
      {loadError && <StatusPanel variant="error" action={retry}>{loadError}</StatusPanel>}
      {securityState && <>
        <SecurityStatusRow
          icon={ready ? <ShieldCheck className="h-5 w-5" /> : needsConfirmation
            ? <ShieldAlert className="h-5 w-5" /> : <Shield className="h-5 w-5" />}
          tone={ready ? "success" : needsConfirmation ? "warning" : "muted"}
          title={t("settings.security.encryption.verification", { defaultValue: "Device verification" })}
          description={deviceStatusDescription(t, securityState)}
          action={needsConfirmation
            ? <Button disabled={disabled} onClick={() => onSetup()}>{t("securitySetup.confirmTitle", { defaultValue: "Confirm this device" })}</Button>
            : !ready ? retry : null}
        />
        <SecurityStatusRow
          icon={<KeyRound className="h-5 w-5" />}
          tone={securityState.recovery === "enabled" ? "success" : "muted"}
          title={t("settings.security.encryption.recovery.title", { defaultValue: "Recovery" })}
          description={recoveryStatusDescription(t, securityState)}
          action={recoveryAction}
        />
        {!detailsOpen && securityState.backup === "downloading" && <p role="status" className="text-sm text-muted-foreground">
          {t("securitySetup.restoringHistory", { defaultValue: "Older encrypted messages are still being restored in the background." })}
        </p>}
        {!detailsOpen && ["creating", "enabling", "resuming"].includes(securityState.backup) && <p role="status" className="text-sm text-muted-foreground">
          {t("securitySetup.connectingBackup", { defaultValue: "Message backup is still connecting in the background." })}
        </p>}
      </>}
      {securityState && <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
        <CollapsibleTrigger asChild>
          <Button variant="ghost">{t("securitySetup.details", { defaultValue: "Security details" })}<ChevronDown aria-hidden="true" className={detailsOpen ? "rotate-180" : undefined} /></Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-4">
          <SecurityDetails clientId={activeClientId} state={securityState} checking={loading}
            loadFailed={Boolean(loadError)} onRetry={onRefresh} summaryVisible />
        </CollapsibleContent>
      </Collapsible>}
    </SettingsPanel>
  );
}

export function SecuritySessionsPanel({
  devices,
  loading,
  loadError,
  actionError,
  verifyingDeviceId,
  onRetry,
  otherSessionCount,
  isRemovingOthers,
  onRemoveOthers,
  onVerifyDevice,
  onDeleteDevice,
}: {
  devices: DeviceInfo[] | null;
  loading: boolean;
  loadError: string | null;
  actionError: string | null;
  verifyingDeviceId: string | null;
  onRetry: () => void;
  otherSessionCount: number;
  isRemovingOthers: boolean;
  onRemoveOthers: () => void;
  onVerifyDevice: (deviceId: string) => void;
  onDeleteDevice: (device: DeviceInfo) => void;
}) {
  const { t } = useTranslation();
  return (
    <SettingsPanel
      className="[&_button]:h-auto [&_button]:min-h-9 [&_button]:whitespace-normal"
      heading={(
        <SettingsSectionHeader
          setting={settings.account.sessions}
          description={t("settings.security.sessions.description", {
            defaultValue: "Matrix sessions currently signed in to your account.",
          })}
        />
      )}
      action={(
        <Button
          variant="destructive-outline"
          disabled={loading || devices === null || otherSessionCount === 0 || isRemovingOthers || verifyingDeviceId !== null}
          onClick={onRemoveOthers}
        >
          {isRemovingOthers && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
          {t("settings.security.sessions.removeOthers", {
            defaultValue: "Sign out the other session ({{count}})",
            defaultValue_other: "Sign out all other sessions ({{count}})",
            count: otherSessionCount,
          })}
        </Button>
      )}
    >
      {loadError && <StatusPanel variant="error" className="break-words" action={
        <Button variant="outline" disabled={loading} onClick={onRetry}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>
      }>{loadError}</StatusPanel>}
      {actionError && <StatusPanel variant="error" className="break-words">{actionError}</StatusPanel>}
      {verifyingDeviceId && <p role="status" className="text-sm text-muted-foreground">
        {t("settings.security.verification.starting", { defaultValue: "Requesting device confirmation…" })}
      </p>}
      {(loading || devices !== null) && <div className="overflow-hidden rounded-xl border border-border/70 bg-card" data-settings-group>
        {loading ? (
          <div role="status" className="flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
            <Loader2 aria-hidden="true" className="h-5 w-5 shrink-0 animate-spin motion-reduce:animate-none" />
            {t("settings.security.sessions.loading", { defaultValue: "Loading sessions…" })}
          </div>
        ) : devices?.length === 0 ? (
          <div className="p-6 text-center text-sm text-muted-foreground">
            {t("settings.security.sessions.noDevices", { defaultValue: "No sessions found" })}
          </div>
        ) : (
          <div className="divide-y divide-border/70">
            {devices?.map((device) => (
              <SecuritySettingsDeviceRow
                key={device.device_id}
                device={device}
                disabled={isRemovingOthers || verifyingDeviceId !== null}
                onVerify={() => onVerifyDevice(device.device_id)}
                onDelete={() => onDeleteDevice(device)}
              />
            ))}
          </div>
        )}
      </div>}
    </SettingsPanel>
  );
}

type StatusTone = "success" | "warning" | "danger" | "muted";

function SecurityStatusRow({
  icon,
  tone,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  tone: StatusTone;
  title: string;
  description: string;
  action: ReactNode;
}) {
  const toneClass = {
    success: "bg-success/10 text-success",
    warning: "bg-warning/10 text-warning",
    danger: "bg-destructive/10 text-destructive",
    muted: "bg-muted text-muted-foreground",
  }[tone];
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3">
      <div className="flex min-w-0 flex-1 basis-64 items-center gap-3">
        <StatusIcon className={toneClass}>{icon}</StatusIcon>
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="break-words text-xs text-muted-foreground">{description}</p>
        </div>
      </div>
      {action}
    </div>
  );
}

function StatusIcon({ className, children }: { className: string; children: ReactNode }) {
  return (
    <div className={cn(
      "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg",
      className,
    )}>
      {children}
    </div>
  );
}
