import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { SecurityState } from "@/core/types";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";

export function deviceStatusDescription(t: TFunction, state: SecurityState): string {
  switch (state.device_verification) {
    case "verified":
      return t("securitySetup.deviceReadyDescription", { defaultValue: "This device is ready for encrypted chats." });
    case "unverified":
      return state.cross_signing_identity_exists
        ? t("securitySetup.deviceNeedsConfirmation", { defaultValue: "Confirm this device to access your encrypted chats." })
        : t("securitySetup.devicePreparing", { defaultValue: "This device is being set up for encrypted chats." });
    default:
      return t("securitySetup.deviceChecking", { defaultValue: "This device's access to encrypted chats is still being checked." });
  }
}

export function recoveryStatusDescription(t: TFunction, state: SecurityState): string {
  switch (state.recovery_setup) {
    case "create_key":
      return t("securitySetup.recoveryNotSetUp", { defaultValue: "Recovery is not set up. Save a recovery key so you can regain access if you lose your devices." });
    case "change_key":
      return t("securitySetup.recoverySetUp", { defaultValue: "Recovery is set up." });
    case "recover":
      return t("securitySetup.recoveryNeedsKey", { defaultValue: "Use your recovery key to restore access to your encrypted chats on this device." });
    case "verify_device":
      return t("settings.security.encryption.recovery.confirmDevice", { defaultValue: "Confirm this device before creating a recovery key." });
    case "reconnect_backup":
      return t("settings.security.encryption.recovery.reconnectBackup", { defaultValue: "Your message backup exists, but this device cannot access it. Set up recovery from a device that can access that backup." });
    default:
      return t("settings.security.encryption.recovery.unavailable", { defaultValue: "Recovery options could not be checked. Retry to refresh your security status." });
  }
}

function backupDescription(t: TFunction, state: SecurityState): string {
  switch (state.backup) {
    case "enabled":
      return t("securitySetup.backupConnected", { defaultValue: "This device is connected to message backup." });
    case "creating":
    case "enabling":
    case "resuming":
      return t("securitySetup.connectingBackup", { defaultValue: "Message backup is still connecting in the background." });
    case "downloading":
      return t("securitySetup.restoringHistory", { defaultValue: "Older encrypted messages are still being restored in the background." });
    case "disabling":
      return t("securitySetup.backupDisconnecting", { defaultValue: "Message backup is being disconnected." });
    default:
      if (state.remote_backup === "present") return t("securitySetup.backupNotConnected", { defaultValue: "A message backup exists, but this device is not connected to it." });
      if (state.remote_backup === "absent") return t("securitySetup.backupNotSetUp", { defaultValue: "Message backup is not set up." });
      return t("securitySetup.backupUnknown", { defaultValue: "Message backup status is not available yet." });
  }
}

function identityDescription(t: TFunction, state: SecurityState): string {
  if (!state.cross_signing_identity_exists) return t("securitySetup.identityPending", { defaultValue: "Your encrypted identity has not been found. Setup may still be in progress." });
  if (state.cross_signing_private_keys === "complete") return t("securitySetup.identityAvailable", { defaultValue: "This device has the identity keys needed to confirm your other devices." });
  return t("securitySetup.identityIncomplete", { defaultValue: "Your encrypted identity exists, but this device does not have all of its private keys. Confirm this device or use your recovery key to restore them." });
}

/** Read-only explanation shared by setup and settings. Inspection never ends a task. */
export function SecurityDetails({ clientId, state, checking, loadFailed, onRetry, summaryVisible = false }: {
  clientId: string | null;
  state: SecurityState | null;
  checking: boolean;
  loadFailed: boolean;
  onRetry: () => void;
  summaryVisible?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-4">
      {!summaryVisible && checking && <p role="status" className="text-sm text-muted-foreground">{t("securitySetup.checkTitle", { defaultValue: "Checking this device" })}</p>}
      {!summaryVisible && loadFailed && <StatusPanel variant="error" action={
        <Button variant="outline" disabled={checking || !clientId} onClick={onRetry}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>
      }>{t("securitySetup.checkFailed", { defaultValue: "Security options could not be checked. Check your connection and retry." })}</StatusPanel>}
      {state && <dl className="space-y-4 text-sm">
        {!summaryVisible && <>
          <div><dt className="font-medium">{t("securitySetup.thisDevice", { defaultValue: "This device" })}</dt><dd className="text-muted-foreground">{deviceStatusDescription(t, state)}</dd></div>
          <div><dt className="font-medium">{t("settings.security.encryption.recovery.title", { defaultValue: "Recovery" })}</dt><dd className="text-muted-foreground">{recoveryStatusDescription(t, state)}</dd></div>
        </>}
        <div><dt className="font-medium">{t("securitySetup.messageBackup", { defaultValue: "Message backup" })}</dt><dd className="text-muted-foreground">{backupDescription(t, state)}</dd></div>
        <div><dt className="font-medium">{t("settings.security.encryption.identity.title", { defaultValue: "Encrypted identity" })}</dt><dd className="text-muted-foreground">{identityDescription(t, state)}</dd></div>
      </dl>}
      {state?.recovery_setup === "change_key" && <p className="text-sm text-muted-foreground">{t("securitySetup.previousKeyDetails", { defaultValue: "Tungstn cannot show a previously created key. Replacing it makes old keys and emergency kits unusable." })}</p>}
      {!summaryVisible && clientId && <p className="break-all text-xs text-muted-foreground">{clientId}</p>}
    </div>
  );
}
