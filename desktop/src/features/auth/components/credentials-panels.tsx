import { ArrowLeft, ExternalLink, Globe, Loader2, UserPlus } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import type { AuthMode } from "../model/login";

type PasswordButtonVariant = "default" | "outline";

export function CredentialsServerBadge({
  homeserverUrl,
  serverName,
  onChangeHomeserver,
}: {
  homeserverUrl: string | undefined;
  serverName?: string | null;
  onChangeHomeserver: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="space-y-2 rounded-lg bg-muted/50 px-3 py-2">
      <div className="flex items-start gap-2">
        <Globe className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1 break-words">
          <p className="text-xs text-muted-foreground">{t("auth.accountProvider", { defaultValue: "Account provider" })}</p>
          <p className="text-sm font-medium">{serverName ?? homeserverUrl}</p>
          {serverName && <p className="mt-1 break-all text-xs text-muted-foreground">{homeserverUrl}</p>}
        </div>
      </div>
      <Button
        type="button"
        variant="link"
        size="sm"
        onClick={onChangeHomeserver}
        className="h-auto whitespace-normal p-0 text-left text-xs"
      >
        {t("auth.actions.useAnotherServer", { defaultValue: "Use another server" })}
      </Button>
    </div>
  );
}

export function AuthModeTabs({
  authMode,
  onModeChange,
}: {
  authMode: AuthMode;
  onModeChange: (mode: AuthMode) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="grid grid-cols-2 gap-1 rounded-lg bg-muted/45 p-1">
      <Button
        type="button"
        variant={authMode === "sign-in" ? "secondary" : "ghost"}
        size="sm"
        aria-pressed={authMode === "sign-in"}
        onClick={() => onModeChange("sign-in")}
        className="h-auto min-h-8 whitespace-normal"
      >
        {t("auth.actions.signIn", { defaultValue: "Sign in" })}
      </Button>
      <Button
        type="button"
        variant={authMode === "create-account" ? "secondary" : "ghost"}
        size="sm"
        aria-pressed={authMode === "create-account"}
        onClick={() => onModeChange("create-account")}
        className="h-auto min-h-8 whitespace-normal"
      >
        {t("auth.actions.createAccount", { defaultValue: "Create account" })}
      </Button>
    </div>
  );
}

export function AuthDivider() {
  const { t } = useTranslation();

  return (
    <div className="flex items-center gap-3 text-xs text-muted-foreground">
      <Separator className="flex-1 bg-border/60" />
      <span>{t("common.conjunction.or", { defaultValue: "or" })}</span>
      <Separator className="flex-1 bg-border/60" />
    </div>
  );
}

export function PasswordSignInForm({
  username,
  password,
  disabled,
  isPending,
  buttonVariant,
  onUsernameChange,
  onPasswordChange,
  onSubmit,
  onStartPasswordReset,
}: {
  username: string;
  password: string;
  disabled: boolean;
  isPending: boolean;
  buttonVariant: PasswordButtonVariant;
  onUsernameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onSubmit: () => Promise<void> | void;
  onStartPasswordReset: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-col gap-2">
        <Label htmlFor="username">
          {t("auth.fields.username", { defaultValue: "Username" })}
        </Label>
        <Input
          id="username"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          disabled={disabled}
          onChange={(event) => onUsernameChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") document.getElementById("password")?.focus();
          }}
          autoFocus
        />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="password">
          {t("auth.fields.password", { defaultValue: "Password" })}
        </Label>
        <Input
          id="password"
          name="password"
          autoComplete="current-password"
          type="password"
          value={password}
          disabled={disabled}
          onChange={(event) => onPasswordChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void onSubmit();
          }}
        />
        <div className="flex justify-end">
          <Button
            type="button"
            variant="link"
            size="sm"
            onClick={onStartPasswordReset}
            disabled={disabled}
            className="h-auto p-0 text-xs"
          >
            {t("auth.actions.forgotPassword", { defaultValue: "Forgot password?" })}
          </Button>
        </div>
      </div>
      <Button
        className="h-auto min-h-9 w-full whitespace-normal"
        variant={buttonVariant}
        onClick={() => { void onSubmit(); }}
        disabled={disabled || !username.trim() || !password}
      >
        {isPending ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
            {t("auth.actions.signingIn", { defaultValue: "Signing in…" })}
          </>
        ) : (
          t("auth.actions.signIn", { defaultValue: "Sign in" })
        )}
      </Button>
    </>
  );
}

export function AccountCreationPanel({
  supportsRegistration,
  supportsSignIn,
  isLoading,
  homeserverOrigin,
  onCreateAccount,
  onOpenHomeserver,
  onCancel,
}: {
  supportsRegistration: boolean;
  supportsSignIn: boolean;
  isLoading: boolean;
  homeserverOrigin: string | null;
  onCreateAccount: () => void;
  onOpenHomeserver: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const createButton = useRef<HTMLButtonElement>(null);
  const restoreCreateFocus = useRef(false);
  useLayoutEffect(() => {
    if (!isLoading && restoreCreateFocus.current) {
      restoreCreateFocus.current = false;
      createButton.current?.focus();
    }
  }, [isLoading]);

  if (supportsRegistration) {
    return (
      <div className="space-y-4">
        <div className="rounded-lg bg-muted/45 px-4 py-3">
          <p className="text-sm font-medium text-foreground">
            {t("auth.createAccountInBrowser.title", {
              defaultValue: "Create account in browser",
            })}
          </p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("auth.createAccountInBrowser.returnDescription", {
              defaultValue: "Create your account with this provider in your browser. When it finishes, Tungstn will sign you in and help you set up this device. The provider decides whether new accounts are allowed.",
            })}
          </p>
        </div>
        <Button ref={createButton} className="h-auto min-h-9 w-full whitespace-normal" onClick={onCreateAccount} disabled={isLoading}>
          {isLoading ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" /> : <UserPlus className="h-4 w-4" />}
          {t("auth.actions.createAccount", { defaultValue: "Create account" })}
          <ExternalLink className="h-4 w-4" />
        </Button>
        {isLoading && (
          <>
            <p role="status" className="text-sm text-muted-foreground">
              {t("auth.createAccountInBrowser.waiting", { defaultValue: "Finish creating your account in the browser. Waiting for this provider to return you to Tungstn…" })}
            </p>
            <Button className="h-auto min-h-9 w-full whitespace-normal" variant="outline" onClick={() => {
              restoreCreateFocus.current = true;
              onCancel();
            }}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-lg bg-muted/45 px-4 py-3">
        <p className="text-sm font-medium text-foreground">
          {t("auth.accountCreationFallback.title", {
            defaultValue: "Check account creation with your provider",
          })}
        </p>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {supportsSignIn
            ? t("auth.accountCreationFallback.description", {
              defaultValue: "This provider does not advertise signup that returns to Tungstn. Open its website to check how to create an account, then return here and choose Sign in.",
            })
            : t("auth.accountCreationFallback.unsupportedSignIn", {
              defaultValue: "This provider does not offer a sign-in method supported by Tungstn yet. You can check its website for account options, or use another server to sign in with Tungstn.",
            })}
        </p>
      </div>
      <Button
        className="h-auto min-h-9 w-full whitespace-normal"
        variant="outline"
        onClick={onOpenHomeserver}
        disabled={!homeserverOrigin}
      >
        <Globe className="h-4 w-4" />
        {t("auth.actions.openHomeserver", { defaultValue: "Open homeserver" })}
        <ExternalLink className="h-4 w-4" />
      </Button>
    </div>
  );
}

export function AuthBackButton({
  isResetMode,
  onBackToSignIn,
  onBackToHomeserver,
}: {
  isResetMode: boolean;
  onBackToSignIn: () => void;
  onBackToHomeserver: () => void;
}) {
  const { t } = useTranslation();

  return (
    <Button
      variant="ghost"
      className="h-auto min-h-9 w-full whitespace-normal"
      onClick={isResetMode ? onBackToSignIn : onBackToHomeserver}
    >
      <ArrowLeft className="h-4 w-4" />
      {isResetMode
        ? t("auth.actions.backToSignIn", { defaultValue: "Back to sign in" })
        : t("common.actions.back", { defaultValue: "Back" })}
    </Button>
  );
}
