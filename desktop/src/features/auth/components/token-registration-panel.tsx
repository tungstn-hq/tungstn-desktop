import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { probeTokenRegistration } from "@/core/bridge/auth";
import type { TokenRegistrationFailure } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { usePasswordStrength } from "@/hooks/use-password-strength";
import { AuthDivider } from "./credentials-panels";
import { PasswordStrengthMeter } from "./password-strength-meter";

interface Props {
  homeserverUrl: string;
  hasBrowserSignup: boolean;
  disabled: boolean;
  onCreated: (userId: string, password: string) => void;
  children: ReactNode;
}

export function TokenRegistrationPanel({ homeserverUrl, hasBrowserSignup, disabled, onCreated, children }: Props) {
  const { t } = useTranslation();
  const [capability, setCapability] = useState<"checking" | "available" | "unavailable" | "error">("checking");
  const [check, setCheck] = useState(0);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [token, setToken] = useState("");
  const [failure, setFailure] = useState<TokenRegistrationFailure | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const session = useRef<string | null>(null);
  const mounted = useRef(false);
  const strength = usePasswordStrength(password, [username]);
  const mismatch = confirmation.length > 0 && password !== confirmation;
  const canSubmit = Boolean(username.trim() && token.trim() && strength.isStrong && password === confirmation);

  useEffect(() => {
    mounted.current = true;
    let current = true;
    probeTokenRegistration(homeserverUrl).then(
      (available) => { if (current) setCapability(available ? "available" : "unavailable"); },
      () => { if (current) setCapability("error"); },
    );
    return () => { current = false; mounted.current = false; };
  }, [homeserverUrl, check]);

  const retryDiscovery = () => {
    setCapability("checking");
    setCheck((previous) => previous + 1);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const auth = useClientStore.getState();
    if (auth.isLoading || !canSubmit || failure === "unsupported") return;
    setSubmitting(true);
    setFailure(null);
    try {
      const result = await auth.registerWithToken(homeserverUrl, username.trim(), password, token.trim(), session.current);
      if (!mounted.current || !result) return;
      if (result.status === "created") {
        onCreated(result.user_id, password);
      } else {
        session.current = result.session ?? null;
        setFailure(result.reason);
      }
    } catch {
      if (mounted.current) setFailure("other");
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  };

  function failureMessage(reason: TokenRegistrationFailure) {
    switch (reason) {
      case "token_rejected": return t("auth.tokenRegistration.tokenRejected", { defaultValue: "The homeserver rejected this registration token. Check the token or ask your administrator for a new one." });
      case "username_taken": return t("auth.tokenRegistration.usernameTaken", { defaultValue: "This username is already in use. Choose another username." });
      case "invalid_username": return t("auth.tokenRegistration.invalidUsername", { defaultValue: "Choose a valid username for this homeserver." });
      case "weak_password": return t("auth.tokenRegistration.weakPassword", { defaultValue: "Choose a password that meets your homeserver’s requirements." });
      case "rate_limited": return t("auth.tokenRegistration.rateLimited", { defaultValue: "The homeserver received too many attempts. Wait a little before trying again." });
      case "unsupported": return t("auth.tokenRegistration.unsupported", { defaultValue: "The homeserver’s registration requirements changed. Check the available signup options again." });
      case "other": return t("auth.tokenRegistration.failed", { defaultValue: "Account creation could not be confirmed. Retry, or try signing in if the account was created." });
    }
  }

  const submitLabel = submitting
    ? t("auth.tokenRegistration.creating", { defaultValue: "Creating account…" })
    : t("auth.tokenRegistration.create", { defaultValue: "Create account with token" });

  return (
    <fieldset className="min-w-0 space-y-4" disabled={submitting}>
      {(hasBrowserSignup || capability === "unavailable" || capability === "error") && children}
      {capability === "checking" && !hasBrowserSignup && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("auth.tokenRegistration.checking", { defaultValue: "Checking registration options…" })}
        </p>
      )}
      {capability === "error" && (
        <>
          <p role="alert" className="text-sm text-destructive">
            {t("auth.tokenRegistration.probeFailed", { defaultValue: "Could not check whether this homeserver accepts registration tokens." })}
          </p>
          <Button type="button" variant="outline" onClick={retryDiscovery} disabled={disabled}>
            {t("common.actions.retry", { defaultValue: "Retry" })}
          </Button>
        </>
      )}
      {capability === "available" && (
        <>
          {hasBrowserSignup && <AuthDivider />}
          <form className="space-y-4" onSubmit={(event) => { void submit(event); }}>
            <div className="flex flex-col gap-2">
              <Label htmlFor="registration-username">{t("auth.fields.username", { defaultValue: "Username" })}</Label>
              <Input
                id="registration-username" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false}
                required disabled={disabled} value={username}
                onChange={(event) => { session.current = null; setUsername(event.target.value); }}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="registration-password">{t("auth.fields.password", { defaultValue: "Password" })}</Label>
              <Input
                id="registration-password" name="password" type="password" autoComplete="new-password"
                aria-describedby={password ? "registration-password-strength" : undefined}
                required disabled={disabled} value={password}
                onChange={(event) => { session.current = null; setPassword(event.target.value); }}
              />
              {password && <PasswordStrengthMeter id="registration-password-strength" strength={strength} />}
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="registration-confirm-password">
                {t("auth.tokenRegistration.confirmPassword", { defaultValue: "Confirm password" })}
              </Label>
              <Input
                id="registration-confirm-password" name="confirmPassword" type="password" autoComplete="new-password"
                aria-invalid={mismatch} aria-describedby={mismatch ? "registration-password-mismatch" : undefined}
                required disabled={disabled} value={confirmation} onChange={(event) => setConfirmation(event.target.value)}
              />
              {mismatch && (
                <p id="registration-password-mismatch" role="alert" className="text-xs text-destructive">
                  {t("auth.resetPassword.errors.passwordMismatch", { defaultValue: "The passwords do not match." })}
                </p>
              )}
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="registration-token">{t("auth.tokenRegistration.token", { defaultValue: "Registration token" })}</Label>
              <Input id="registration-token" name="registrationToken" type="password" autoComplete="off" spellCheck={false}
                required disabled={disabled} value={token} onChange={(event) => setToken(event.target.value)} />
            </div>
            {failure && <p role="alert" className="text-sm text-destructive">{failureMessage(failure)}</p>}
            {failure === "unsupported" ? (
              <Button type="button" variant="outline" onClick={() => { setFailure(null); retryDiscovery(); }}>
                {t("common.actions.retry", { defaultValue: "Retry" })}
              </Button>
            ) : (
              <Button type="submit" className="w-full" disabled={disabled || submitting || !canSubmit}>
                {submitLabel}
              </Button>
            )}
          </form>
        </>
      )}
    </fieldset>
  );
}
