import { SsoCleanupNotice } from "@/features/auth";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import * as authBridge from "@/core/bridge/auth";
import * as verificationBridge from "@/core/bridge/verification";
import type {
  DeviceInfo,
  SecurityState,
  VerificationFlowRef,
} from "@/core/types";
import { SecuritySettingsActiveVerificationFlow } from "@/features/settings/components/security-settings-active-flow";
import {
  ChangePasswordDialog,
  RemoveSessionDialog,
  SessionCleanupDialog,
} from "@/features/settings/components/security-settings-dialogs";
import {
  SecurityEncryptionPanel,
  SecurityPasswordPanel,
  SecuritySessionsPanel,
} from "@/features/settings/components/security-settings-panels";
import {
  formatPasswordStrengthLabel,
  getPasswordChangeValidationError,
} from "@/features/settings/components/security-settings-model";
import { openSecuritySetup, useSecuritySetupOpen, useVerificationStore } from "@/features/verification";
import { usePasswordStrength } from "@/hooks/use-password-strength";
import { useClientStore } from "@/stores/client-store";
import { subscribeWorkspaceGeneration, workspaceGeneration } from "@/stores/workspace-generation";
import { useSecuritySettingsScope } from "./use-security-settings-scope";

export function SecuritySettings() {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const generation = useSyncExternalStore(subscribeWorkspaceGeneration, workspaceGeneration);
  return <AccountSecuritySettings key={JSON.stringify([activeClientId, generation])}
    activeClientId={activeClientId} generation={generation} />;
}

function AccountSecuritySettings({ activeClientId, generation }: {
  activeClientId: string | null;
  generation: number;
}) {
  const { t } = useTranslation();
  const isCurrent = useSecuritySettingsScope(activeClientId, generation);
  const requestDeviceVerification = useVerificationStore(
    (state) => state.requestDeviceVerification,
  );
  const setupOpen = useSecuritySetupOpen();
  const setupWasOpen = useRef(setupOpen);
  const [securityState, setSecurityState] = useState<SecurityState | null>(null);
  const [securityLoading, setSecurityLoading] = useState(true);
  const [securityLoadError, setSecurityLoadError] = useState<string | null>(null);
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [devicesLoading, setDevicesLoading] = useState(Boolean(activeClientId));
  const [devicesLoadError, setDevicesLoadError] = useState<string | null>(null);
  const [verificationFlow, setVerificationFlow] = useState<VerificationFlowRef | null>(null);
  const [verifyingDeviceId, setVerifyingDeviceId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newPasswordConfirm, setNewPasswordConfirm] = useState("");
  const [isChangingPassword, setIsChangingPassword] = useState(false);
  const [changePasswordError, setChangePasswordError] = useState<string | null>(null);
  const [passwordChangeSuccess, setPasswordChangeSuccess] = useState(false);

  const [deleteTargetDevice, setDeleteTargetDevice] = useState<DeviceInfo | null>(null);
  const [deletePassword, setDeletePassword] = useState("");
  const [isDeletingDevice, setIsDeletingDevice] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [otherCleanupOpen, setOtherCleanupOpen] = useState(false);
  const [otherCleanupPassword, setOtherCleanupPassword] = useState("");
  const [isCleaningOthers, setIsCleaningOthers] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const securityRequestRef = useRef(0);
  const devicesRequestRef = useRef(0);
  const administrationPending = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const rememberOpener = () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  const restoreFocus = (event: Event) => {
    event.preventDefault();
    if (isCurrent()) (opener.current?.isConnected ? opener.current : settingsRef.current)?.focus();
  };

  const passwordStrength = usePasswordStrength(
    newPassword,
    activeClientId ? [activeClientId] : [],
  );
  const passwordStrengthLabel = formatPasswordStrengthLabel(t, passwordStrength.label);
  const passwordStrengthSegments = newPassword ? Math.max(1, passwordStrength.score + 1) : 0;
  const passwordMismatch = newPasswordConfirm.length > 0 && newPassword !== newPasswordConfirm;
  const canChangePassword = Boolean(
    activeClientId &&
    currentPassword &&
    newPassword &&
    newPasswordConfirm &&
    !passwordMismatch &&
    passwordStrength.isStrong &&
    !isChangingPassword,
  );

  const loadSecurityState = useCallback(async () => {
    if (!activeClientId || !isCurrent()) return;
    const request = ++securityRequestRef.current;
    setSecurityLoading(true);
    setSecurityLoadError(null);
    const isLatest = () => isCurrent() && request === securityRequestRef.current;
    try {
      const nextState = await verificationBridge.getSecurityState(activeClientId);
      if (isLatest()) {
        setSecurityState(nextState);
        setSecurityLoadError(null);
      }
    } catch (loadError) {
      if (isLatest()) {
        setSecurityState(null);
        setSecurityLoadError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    } finally {
      if (isLatest()) setSecurityLoading(false);
    }
  }, [activeClientId, isCurrent]);

  const loadDevices = useCallback(async () => {
    if (!activeClientId || !isCurrent()) return;
    const request = ++devicesRequestRef.current;
    const isLatest = () => isCurrent() && request === devicesRequestRef.current;
    setDevicesLoading(true);
    setDevicesLoadError(null);
    try {
      const nextDevices = await verificationBridge.getDevices(activeClientId);
      nextDevices.sort((left, right) => (right.last_seen_ts ?? 0) - (left.last_seen_ts ?? 0));
      if (isLatest()) {
        setDevices(nextDevices);
      }
    } catch (loadError) {
      if (isLatest()) {
        setDevices(null);
        setDevicesLoadError(loadError instanceof Error ? loadError.message : String(loadError));
      }
    } finally {
      if (isLatest()) setDevicesLoading(false);
    }
  }, [activeClientId, isCurrent]);

  const refreshSecurity = useCallback(async () => {
    await Promise.all([
      loadSecurityState(),
      loadDevices(),
    ]);
  }, [loadDevices, loadSecurityState]);

  useEffect(() => {
    if (!activeClientId) {
      setSecurityLoading(false);
      return;
    }
    void refreshSecurity();
  }, [activeClientId, refreshSecurity]);

  useEffect(() => {
    if (setupWasOpen.current && !setupOpen) void refreshSecurity();
    setupWasOpen.current = setupOpen;
  }, [setupOpen, refreshSecurity]);

  const startDeviceVerification = async (deviceId: string) => {
    if (!activeClientId || !isCurrent() || administrationPending.current) return;
    administrationPending.current = true;
    setError(null);
    try {
      setVerifyingDeviceId(deviceId);
      const flow = await requestDeviceVerification(activeClientId, deviceId);
      if (isCurrent()) setVerificationFlow(flow);
    } catch (verificationError) {
      if (!isCurrent()) return;
      setVerifyingDeviceId(null);
      setError(verificationError instanceof Error
        ? verificationError.message
        : String(verificationError));
    } finally {
      administrationPending.current = false;
    }
  };

  const resetChangePasswordForm = () => {
    setCurrentPassword("");
    setNewPassword("");
    setNewPasswordConfirm("");
    setChangePasswordError(null);
  };

  const changePassword = async () => {
    if (!activeClientId || !isCurrent() || administrationPending.current || !changePasswordOpen) return;
    const validationError = getPasswordChangeValidationError(t, {
      activeClientId,
      currentPassword,
      newPassword,
      newPasswordConfirm,
      passwordIsStrong: passwordStrength.isStrong,
    });
    if (validationError !== null) {
      if (validationError) setChangePasswordError(validationError);
      return;
    }
    administrationPending.current = true;
    setIsChangingPassword(true);
    setChangePasswordError(null);
    try {
      await authBridge.changePassword(activeClientId, currentPassword, newPassword);
      if (!isCurrent()) return;
      setChangePasswordOpen(false);
      resetChangePasswordForm();
      setPasswordChangeSuccess(true);
    } catch (passwordError) {
      if (!isCurrent()) return;
      setChangePasswordError(passwordError instanceof Error
        ? passwordError.message
        : String(passwordError));
    } finally {
      administrationPending.current = false;
      if (isCurrent()) setIsChangingPassword(false);
    }
  };

  const confirmDeleteDevice = async () => {
    if (!activeClientId || !isCurrent() || administrationPending.current || !deleteTargetDevice || !deletePassword) return;
    administrationPending.current = true;
    setIsDeletingDevice(true);
    setDeleteError(null);
    try {
      await verificationBridge.deleteDevice(
        activeClientId,
        deleteTargetDevice.device_id,
        deletePassword,
      );
      if (!isCurrent()) return;
      setDeleteTargetDevice(null);
      setDeletePassword("");
      await loadDevices();
    } catch (deleteError) {
      if (isCurrent()) setDeleteError(deleteError instanceof Error ? deleteError.message : String(deleteError));
    } finally {
      administrationPending.current = false;
      if (isCurrent()) setIsDeletingDevice(false);
    }
  };

  const otherSessionCount = devices?.filter((device) => !device.is_current).length ?? 0;
  const removeOtherSessions = async () => {
    if (!activeClientId || !isCurrent() || administrationPending.current || !otherCleanupOpen || !otherCleanupPassword) return;
    administrationPending.current = true;
    setIsCleaningOthers(true);
    setCleanupError(null);
    try {
      await verificationBridge.cleanupAllOtherSessions(activeClientId, otherCleanupPassword);
      if (!isCurrent()) return;
      setOtherCleanupOpen(false);
      setOtherCleanupPassword("");
      await loadDevices();
    } catch (cleanupError) {
      if (isCurrent()) setCleanupError(cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
    } finally {
      administrationPending.current = false;
      if (isCurrent()) setIsCleaningOthers(false);
    }
  };

  if (verificationFlow && activeClientId) {
    return (
      <SecuritySettingsActiveVerificationFlow
        clientId={activeClientId}
        flow={verificationFlow}
        deviceId={verifyingDeviceId}
        isCurrent={isCurrent}
        onComplete={() => {
          if (!isCurrent()) return;
          setVerificationFlow(null);
          setVerifyingDeviceId(null);
          void refreshSecurity();
        }}
        onCancel={() => {
          if (!isCurrent()) return;
          setVerificationFlow(null);
          setVerifyingDeviceId(null);
        }}
      />
    );
  }

  return (
    <div ref={settingsRef} tabIndex={-1} className="space-y-10">
      <SecurityPasswordPanel
        activeClientId={activeClientId}
        passwordChangeSuccess={passwordChangeSuccess}
        onChangePassword={() => {
          if (!isCurrent() || administrationPending.current) return;
          rememberOpener();
          setPasswordChangeSuccess(false);
          setChangePasswordError(null);
          setChangePasswordOpen(true);
        }}
      />

      <SsoCleanupNotice />
      <SecurityEncryptionPanel
        activeClientId={activeClientId}
        securityState={securityState}
        loadError={securityLoadError}
        loading={securityLoading}
        onSetup={(intent) => { if (activeClientId && isCurrent()) openSecuritySetup(activeClientId, intent); }}
        onRefresh={() => { void loadSecurityState(); }}
      />

      <SecuritySessionsPanel
        devices={devices}
        loading={devicesLoading}
        loadError={devicesLoadError}
        actionError={error}
        verifyingDeviceId={verifyingDeviceId}
        onRetry={() => { void loadDevices(); }}
        otherSessionCount={otherSessionCount}
        isRemovingOthers={isCleaningOthers}
        onRemoveOthers={() => {
          if (!isCurrent() || administrationPending.current) return;
          rememberOpener();
          setOtherCleanupPassword("");
          setCleanupError(null);
          setOtherCleanupOpen(true);
        }}
        onVerifyDevice={(deviceId) => { void startDeviceVerification(deviceId); }}
        onDeleteDevice={(device) => {
          if (!isCurrent() || administrationPending.current) return;
          rememberOpener();
          setDeletePassword("");
          setDeleteError(null);
          setDeleteTargetDevice(device);
        }}
      />

      <ChangePasswordDialog
        onCloseAutoFocus={restoreFocus}
        state={{
          open: changePasswordOpen,
          currentPassword,
          newPassword,
          newPasswordConfirm,
          passwordStrength,
          passwordStrengthLabel,
          passwordStrengthSegments,
          passwordMismatch,
          canChangePassword,
          isChangingPassword,
          error: changePasswordError,
        }}
        actions={{
          onOpenChange: (open) => {
            if (open) {
              setChangePasswordOpen(true);
            } else if (!isChangingPassword) {
              setChangePasswordOpen(false);
              resetChangePasswordForm();
            }
          },
          onCurrentPasswordChange: setCurrentPassword,
          onNewPasswordChange: setNewPassword,
          onNewPasswordConfirmChange: setNewPasswordConfirm,
          onSubmit: () => { void changePassword(); },
        }}
      />

      <RemoveSessionDialog
        onCloseAutoFocus={restoreFocus}
        device={deleteTargetDevice}
        password={deletePassword}
        isRemoving={isDeletingDevice}
        error={deleteError}
        onOpenChange={(open) => {
          if (!open && !isDeletingDevice) {
            setDeleteTargetDevice(null);
            setDeletePassword("");
          }
        }}
        onPasswordChange={setDeletePassword}
        onConfirm={() => { void confirmDeleteDevice(); }}
        onCancel={() => {
          setDeleteTargetDevice(null);
          setDeletePassword("");
        }}
      />

      <SessionCleanupDialog
        onCloseAutoFocus={restoreFocus}
        open={otherCleanupOpen}
        title={t("settings.security.dialogs.removeOthers.title", {
          defaultValue: "Sign out all other sessions?",
        })}
        description={t("settings.security.dialogs.removeOthers.description", {
          defaultValue: "This will sign out {{count}} other session. This session will stay signed in. Enter your password to confirm.",
          defaultValue_other: "This will sign out {{count}} other sessions. This session will stay signed in. Enter your password to confirm.",
          count: otherSessionCount,
        })}
        passwordInputId="other-session-cleanup-password"
        password={otherCleanupPassword}
        isBusy={isCleaningOthers}
        error={cleanupError}
        submitLabel={t("settings.security.dialogs.removeOthers.submit", {
          defaultValue: "Sign out all other sessions",
        })}
        busyLabel={t("common.status.signingOut", { defaultValue: "Signing out…" })}
        submitDisabled={
          isCleaningOthers || !otherCleanupPassword || otherSessionCount === 0
        }
        onPasswordChange={setOtherCleanupPassword}
        onConfirm={() => { void removeOtherSessions(); }}
        onCancel={() => {
          setOtherCleanupOpen(false);
          setOtherCleanupPassword("");
        }}
      />
    </div>
  );
}
