import { Loader2 } from "lucide-react";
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
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPanel } from "@/components/ui/status-panel";
import type { DeviceInfo } from "@/core/types";
import type { PasswordStrengthResult } from "@/lib/password-strength";
import { cn } from "@/lib/utils";
import {
  PASSWORD_STRENGTH_SEGMENTS,
  passwordStrengthColorClass,
} from "./security-settings-model";

export interface ChangePasswordDialogState {
  open: boolean;
  currentPassword: string;
  newPassword: string;
  newPasswordConfirm: string;
  passwordStrength: PasswordStrengthResult;
  passwordStrengthLabel: string;
  passwordStrengthSegments: number;
  passwordMismatch: boolean;
  canChangePassword: boolean;
  isChangingPassword: boolean;
  error: string | null;
}

export interface ChangePasswordDialogActions {
  onOpenChange: (open: boolean) => void;
  onCurrentPasswordChange: (value: string) => void;
  onNewPasswordChange: (value: string) => void;
  onNewPasswordConfirmChange: (value: string) => void;
  onSubmit: () => void;
}

export function ChangePasswordDialog({
  state,
  actions,
  onCloseAutoFocus,
}: {
  state: ChangePasswordDialogState;
  actions: ChangePasswordDialogActions;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={state.open} onOpenChange={actions.onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus} className="max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md overflow-y-auto break-words p-0 [&_button:not([data-slot=dialog-close])]:h-auto [&_button:not([data-slot=dialog-close])]:min-h-9 [&_button:not([data-slot=dialog-close])]:whitespace-normal">
        <DialogHeader className="mb-0 pb-0 pl-6 pr-12 pt-6">
          <DialogTitle className="text-2xl font-semibold">
            {t("settings.security.password.dialog.title", { defaultValue: "Change password" })}
          </DialogTitle>
          <DialogDescription>
            {t("settings.security.password.dialog.description", {
              defaultValue: "Enter your current password and choose a strong new password.",
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-6 py-6">
          <PasswordField
            id="account-current-password"
            label={t("settings.security.password.fields.current", {
              defaultValue: "Current password",
            })}
            value={state.currentPassword}
            disabled={state.isChangingPassword}
            autoComplete="current-password"
            describedBy={state.error ? "password-change-error" : undefined}
            onChange={actions.onCurrentPasswordChange}
          />
          <PasswordField
            id="account-new-password"
            label={t("settings.security.password.fields.new", { defaultValue: "New password" })}
            value={state.newPassword}
            disabled={state.isChangingPassword}
            autoComplete="new-password"
            describedBy="password-strength"
            onChange={actions.onNewPasswordChange}
          />
          <div className="grid grid-cols-5 gap-1" aria-hidden="true">
            {PASSWORD_STRENGTH_SEGMENTS.map((segment) => (
              <div
                key={segment}
                className={cn(
                  "h-1 rounded-full bg-muted",
                  segment < state.passwordStrengthSegments &&
                    passwordStrengthColorClass(state.passwordStrength.score),
                )}
              />
            ))}
          </div>
          <p id="password-strength" className={cn(
            "text-xs",
            state.passwordStrength.isStrong ? "text-success" : "text-muted-foreground",
          )}>
            {state.passwordStrengthLabel}
          </p>
          <PasswordField
            id="account-confirm-new-password"
            label={t("settings.security.password.fields.confirm", {
              defaultValue: "Confirm new password",
            })}
            value={state.newPasswordConfirm}
            disabled={state.isChangingPassword}
            autoComplete="new-password"
            invalid={state.passwordMismatch}
            describedBy={state.passwordMismatch ? "password-mismatch" : undefined}
            onChange={actions.onNewPasswordConfirmChange}
            onEnter={actions.onSubmit}
          />
          {state.passwordMismatch && (
            <p id="password-mismatch" role="alert" className="text-xs text-destructive">
              {t("settings.security.password.errors.mismatch", {
                defaultValue: "The new passwords do not match.",
              })}
            </p>
          )}
          {state.error && (
            <StatusPanel id="password-change-error" variant="error">
              {state.error}
            </StatusPanel>
          )}
        </div>
        <DialogFooter variant="separated" className="sm:flex-wrap">
          <Button
            variant="ghost"
            disabled={state.isChangingPassword}
            onClick={() => actions.onOpenChange(false)}
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button disabled={!state.canChangePassword} onClick={actions.onSubmit}>
            {state.isChangingPassword && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {t("settings.security.password.change.submit", { defaultValue: "Change password" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PasswordField({
  id,
  label,
  value,
  disabled,
  autoComplete,
  describedBy,
  invalid,
  onChange,
  onEnter,
}: {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  autoComplete: string;
  describedBy?: string;
  invalid?: boolean;
  onChange: (value: string) => void;
  onEnter?: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="password"
        value={value}
        disabled={disabled}
        autoComplete={autoComplete}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onEnter?.();
        }}
      />
    </div>
  );
}

export function RemoveSessionDialog({
  device,
  password,
  isRemoving,
  error,
  onCloseAutoFocus,
  onOpenChange,
  onPasswordChange,
  onConfirm,
  onCancel,
}: {
  device: DeviceInfo | null;
  password: string;
  isRemoving: boolean;
  error?: string | null;
  onCloseAutoFocus?: (event: Event) => void;
  onOpenChange: (open: boolean) => void;
  onPasswordChange: (value: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={device !== null} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus} className="max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md overflow-y-auto break-words p-0 [&_button:not([data-slot=dialog-close])]:h-auto [&_button:not([data-slot=dialog-close])]:min-h-9 [&_button:not([data-slot=dialog-close])]:whitespace-normal">
        <DialogHeader className="mb-0 pb-0 pl-6 pr-12 pt-6">
          <DialogTitle className="text-2xl font-semibold">
            {t("settings.security.dialogs.removeSession.title", {
              defaultValue: "Sign out device",
            })}
          </DialogTitle>
          <DialogDescription>
            {t("settings.security.dialogs.removeSession.description", {
              defaultValue: "Enter your account password to remove only {{sessionLabel}} ({{deviceId}}). Other sessions will stay signed in.",
              sessionLabel: device?.display_name || device?.device_id || "this session",
              deviceId: device?.device_id || "this session",
            })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-6 py-6">
          <PasswordField
            id="session-delete-password"
            label={t("auth.fields.password", { defaultValue: "Password" })}
            value={password}
            disabled={isRemoving}
            autoComplete="current-password"
            describedBy={error ? "session-delete-error" : undefined}
            onChange={onPasswordChange}
            onEnter={onConfirm}
          />
          {error && <StatusPanel id="session-delete-error" variant="error">{error}</StatusPanel>}
          {isRemoving && <p role="status" className="text-sm text-muted-foreground">
            {t("settings.security.dialogs.removeSession.busy", { defaultValue: "Signing out device…" })}
          </p>}
        </div>
        <DialogFooter variant="separated" className="sm:flex-wrap">
          <Button variant="ghost" disabled={isRemoving} onClick={onCancel}>
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            variant="destructive"
            disabled={isRemoving || !password}
            onClick={onConfirm}
          >
            {isRemoving && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {error ? t("common.actions.retry", { defaultValue: "Retry" }) : t("settings.security.dialogs.removeSession.submit", {
              defaultValue: "Sign out device",
            })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SessionCleanupDialog({
  open,
  title,
  description,
  passwordInputId,
  password,
  isBusy,
  error,
  onCloseAutoFocus,
  submitLabel,
  busyLabel,
  submitDisabled,
  onPasswordChange,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description: string;
  passwordInputId: string;
  password: string;
  isBusy: boolean;
  error?: string | null;
  onCloseAutoFocus?: (event: Event) => void;
  submitLabel: string;
  busyLabel: string;
  submitDisabled: boolean;
  onPasswordChange: (value: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isBusy) onCancel();
      }}
    >
      <AlertDialogContent size="sm" onCloseAutoFocus={onCloseAutoFocus} className="max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] overflow-y-auto break-words motion-reduce:animate-none [&_button]:h-auto [&_button]:min-h-9 [&_button]:whitespace-normal">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <PasswordField
          id={passwordInputId}
          label={t("auth.fields.password", { defaultValue: "Password" })}
          value={password}
          disabled={isBusy}
          autoComplete="current-password"
          describedBy={error ? `${passwordInputId}-error` : undefined}
          onChange={onPasswordChange}
          onEnter={onConfirm}
        />
        {error && <StatusPanel id={`${passwordInputId}-error`} variant="error">{error}</StatusPanel>}
        {isBusy && <p role="status" className="text-sm text-muted-foreground">{busyLabel}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isBusy} onClick={onCancel}>
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={submitDisabled}
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
          >
            {isBusy && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {isBusy ? busyLabel : error ? t("common.actions.retry", { defaultValue: "Retry" }) : submitLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
