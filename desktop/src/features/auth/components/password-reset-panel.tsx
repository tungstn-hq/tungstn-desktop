import { CheckCircle2, KeyRound, Loader2, Mail } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { PasswordStrengthResult } from "@/lib/password-strength";
import type { ResetPhase } from "../model/login";
import { PasswordStrengthMeter } from "./password-strength-meter";

interface PasswordResetPanelState {
  phase: ResetPhase;
  email: string;
  token: string;
  password: string;
  passwordConfirm: string;
  passwordStrength: PasswordStrengthResult;
  isLoading: boolean;
}

interface PasswordResetPanelActions {
  onEmailChange: (value: string) => void;
  onTokenChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onPasswordConfirmChange: (value: string) => void;
  onRequestEmail: () => Promise<void> | void;
  onSubmitToken: () => Promise<void> | void;
  onComplete: () => Promise<void> | void;
  onDoneSignIn: () => void;
}

export function PasswordResetPanel({
  state,
  actions,
}: {
  state: PasswordResetPanelState;
  actions: PasswordResetPanelActions;
}) {
  const { t } = useTranslation();
  const passwordMismatch =
    state.passwordConfirm.length > 0 && state.password !== state.passwordConfirm;

  return (
    <div className="space-y-4">
      {state.phase === "request" && (
        <>
          <div className="rounded-lg bg-muted/45 px-4 py-3">
            <p className="text-sm font-medium text-foreground">
              {t("auth.resetPassword.requestTitle", {
                defaultValue: "Reset password",
              })}
            </p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t("auth.resetPassword.requestDescription", {
                defaultValue: "Your homeserver will send a confirmation link before the password can change.",
              })}
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="reset-email">
              {t("auth.fields.email", { defaultValue: "Email" })}
            </Label>
            <div className="relative">
              <Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="reset-email"
                type="email"
                value={state.email}
                onChange={(event) => actions.onEmailChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void actions.onRequestEmail();
                }}
                className="pl-10"
                autoFocus
              />
            </div>
          </div>
          <Button
            className="w-full"
            onClick={() => { void actions.onRequestEmail(); }}
            disabled={state.isLoading || !state.email.trim()}
          >
            {state.isLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Mail className="h-4 w-4" />
            )}
            {state.isLoading
              ? t("auth.actions.requestingResetEmail", { defaultValue: "Requesting email…" })
              : t("auth.actions.requestResetEmail", { defaultValue: "Request reset email" })}
          </Button>
        </>
      )}

      {state.phase === "token" && (
        <>
          <div className="flex gap-3 rounded-lg bg-muted/45 px-4 py-3">
            <Mail className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            <div>
              <p className="text-sm font-medium text-foreground">
                {t("auth.resetPassword.tokenTitle", {
                  defaultValue: "Enter email token",
                })}
              </p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {t("auth.resetPassword.tokenDescription", {
                  defaultValue: "This homeserver needs the token from the email before the password can change.",
                })}
              </p>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="reset-token">
              {t("auth.fields.emailToken", { defaultValue: "Email token" })}
            </Label>
            <Input
              id="reset-token"
              value={state.token}
              onChange={(event) => actions.onTokenChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void actions.onSubmitToken();
              }}
              autoFocus
            />
          </div>
          <Button
            className="w-full"
            onClick={() => { void actions.onSubmitToken(); }}
            disabled={state.isLoading || !state.token.trim()}
          >
            {state.isLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <CheckCircle2 className="h-4 w-4" />
            )}
            {t("common.actions.continue", { defaultValue: "Continue" })}
          </Button>
          <Button
            className="w-full"
            variant="ghost"
            onClick={() => { void actions.onRequestEmail(); }}
            disabled={state.isLoading || !state.email.trim()}
          >
            {t("auth.actions.requestAnotherResetEmail", { defaultValue: "Request another email" })}
          </Button>
        </>
      )}

      {state.phase === "complete" && (
        <>
          <div className="flex gap-3 rounded-lg bg-muted/45 px-4 py-3">
            <Mail className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            <div>
              <p className="text-sm font-medium text-foreground">
                {t("auth.resetPassword.emailSentTitle", {
                  defaultValue: "Check your email",
                })}
              </p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {t("auth.resetPassword.emailSentDescription", {
                  defaultValue: "Confirm the link, then enter a new password here.",
                })}
              </p>
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="reset-new-password">
              {t("auth.fields.newPassword", { defaultValue: "New password" })}
            </Label>
            <div className="relative">
              <KeyRound className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="reset-new-password"
                aria-describedby={state.password ? "reset-password-strength" : undefined}
                type="password"
                value={state.password}
                onChange={(event) => actions.onPasswordChange(event.target.value)}
                className="pl-10"
                autoComplete="new-password"
                autoFocus
              />
            </div>
            {state.password && (
              <PasswordStrengthMeter id="reset-password-strength" strength={state.passwordStrength} />
            )}
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="reset-confirm-password">
              {t("auth.fields.confirmNewPassword", {
                defaultValue: "Confirm new password",
              })}
            </Label>
            <div className="relative">
              <KeyRound className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="reset-confirm-password"
                type="password"
                value={state.passwordConfirm}
                onChange={(event) => actions.onPasswordConfirmChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void actions.onComplete();
                }}
                className="pl-10"
                autoComplete="new-password"
              />
            </div>
            {passwordMismatch && (
              <p className="text-xs text-destructive">
                {t("auth.resetPassword.errors.passwordMismatch", {
                  defaultValue: "The passwords do not match.",
                })}
              </p>
            )}
          </div>
          <Button
            className="w-full"
            onClick={() => { void actions.onComplete(); }}
            disabled={
              state.isLoading ||
              !state.password ||
              !state.passwordConfirm ||
              !state.passwordStrength.isStrong ||
              state.password !== state.passwordConfirm
            }
          >
            {state.isLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <KeyRound className="h-4 w-4" />
            )}
            {state.isLoading
              ? t("auth.actions.resettingPassword", { defaultValue: "Resetting password…" })
              : t("auth.actions.resetPassword", { defaultValue: "Reset password" })}
          </Button>
          <Button
            className="w-full"
            variant="ghost"
            onClick={() => { void actions.onRequestEmail(); }}
            disabled={state.isLoading || !state.email.trim()}
          >
            {t("auth.actions.requestAnotherResetEmail", { defaultValue: "Request another email" })}
          </Button>
        </>
      )}

      {state.phase === "done" && (
        <>
          <div className="rounded-lg bg-muted/45 px-4 py-4 text-center">
            <CheckCircle2 className="mx-auto h-6 w-6 text-primary" />
            <p className="mt-3 text-sm font-medium text-foreground">
              {t("auth.resetPassword.doneTitle", {
                defaultValue: "Password reset",
              })}
            </p>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t("auth.resetPassword.doneDescription", {
                defaultValue: "Sign in with your new password.",
              })}
            </p>
          </div>
          <Button
            className="w-full"
            onClick={actions.onDoneSignIn}
          >
            {t("auth.actions.signIn", { defaultValue: "Sign in" })}
          </Button>
        </>
      )}
    </div>
  );
}
