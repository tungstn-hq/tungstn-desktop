/**
 * Shared login form — homeserver probe + password or browser SSO authentication.
 *
 * Provider discovery → credentials (password / SSO).
 */

import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { getElectronApi } from "@/core/platform/electron-api";
import { qrLoginDevelopmentServer } from "../model/qr-login-availability";
import { BrowserSignInSection, type BrowserSignInMethod } from "./browser-sign-in-section";
import { SsoCleanupNotice } from "./sso-cleanup-notice";
import { useClientStore } from "@/stores/client-store";
import { usePasswordStrength } from "@/hooks/use-password-strength";
import { openExternalUrl } from "@/core/platform/external";
import {
  createClientSecret,
  getLoginSubtitle,
  getServerOrigin,
  isSuccessfulAuthResult,
  type AuthMode,
  type LoginStep,
  type ResetPhase,
} from "../model/login";
import { useTranslation } from "react-i18next";
import { StatusPanel } from "@/components/ui/status-panel";
import {
  AccountCreationPanel,
  AuthBackButton,
  AuthDivider,
  AuthModeTabs,
  CredentialsServerBadge,
  PasswordSignInForm,
} from "./credentials-panels";
import { HomeserverStep } from "./homeserver-step";
import { PasswordResetPanel } from "./password-reset-panel";
import { TokenRegistrationPanel } from "./token-registration-panel";

// Production builds omit the active preview and its encoder, even if the URL is configured.
const QrLoginFlow = import.meta.env.DEV ? lazy(() => import("./qr-login-flow")) : () => null;

interface LoginFormProps {
  onSuccess?: () => void;
  renderHeader: (subtitle: string) => ReactNode;
}

export function LoginForm({ onSuccess, renderHeader }: LoginFormProps) {
  const { t } = useTranslation();
  const {
    login,
    loginSso,
    loginOAuth,
    probeHomeserver,
    requestPasswordResetEmail,
    resetPasswordWithEmailToken,
    submitPasswordResetToken,
    isLoading,
    error,
    homeserverInfo,
    resetTransientAuthState,
  } = useClientStore();

  const [homeserverUrl, setHomeserverUrl] = useState("matrix.org");
  const [customServer, setCustomServer] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [createdAccount, setCreatedAccount] = useState<string | null>(null);
  const [step, setStep] = useState<LoginStep>("homeserver");
  const [authMode, setAuthMode] = useState<AuthMode>("sign-in");
  const [pendingSignIn, setPendingSignIn] = useState<BrowserSignInMethod | { kind: "password" } | null>(null);
  const signInRequest = useRef(0);
  const probeRequest = useRef(0);
  const probing = useRef(false);
  const lastProbedInput = useRef<string | null>(null);
  const [resetPhase, setResetPhase] = useState<ResetPhase>("request");
  const [resetEmail, setResetEmail] = useState("");
  const [resetPassword, setResetPassword] = useState("");
  const [resetPasswordConfirm, setResetPasswordConfirm] = useState("");
  const [resetClientSecret, setResetClientSecret] = useState(() => createClientSecret());
  const [resetSid, setResetSid] = useState("");
  const [resetSubmitUrl, setResetSubmitUrl] = useState<string | null>(null);
  const [resetToken, setResetToken] = useState("");
  const [resetSendAttempt, setResetSendAttempt] = useState(1);
  const [localAuthError, setLocalAuthError] = useState<string | null>(null);
  const [qrOpen, setQrOpen] = useState(false);
  const qrButton = useRef<HTMLButtonElement>(null);
  const wasQrOpen = useRef(false);
  const qrServer = qrLoginDevelopmentServer();

  useEffect(() => {
    if (wasQrOpen.current && !qrOpen) qrButton.current?.focus();
    wasQrOpen.current = qrOpen;
  }, [qrOpen]);

  useEffect(() => {
    resetTransientAuthState();
    return () => {
      probeRequest.current += 1;
      signInRequest.current += 1;
      resetTransientAuthState();
    };
  }, [resetTransientAuthState]);

  const resetPasswordStrength = usePasswordStrength(resetPassword, [username, resetEmail]);

  const handleProbe = async () => {
    if (!homeserverUrl.trim() || probing.current) return;
    const request = ++probeRequest.current;
    probing.current = true;
    try {
      const info = await probeHomeserver(homeserverUrl.trim());
      if (!info || request !== probeRequest.current) return;
      if (info.login_hint && (lastProbedInput.current !== homeserverUrl.trim() || !username.trim())) {
        setUsername(info.login_hint);
      }
      lastProbedInput.current = homeserverUrl.trim();
      setStep("credentials");
      setLocalAuthError(null);
    } catch {
      // Error is set in the store
    } finally {
      if (request === probeRequest.current) probing.current = false;
    }
  };

  const handleLogin = async (user: string, secret: string) => {
    if (!homeserverInfo || useClientStore.getState().isLoading || !user.trim() || !secret) return;
    const request = ++signInRequest.current;
    setPendingSignIn({ kind: "password" });
    setLocalAuthError(null);
    try {
      const result = await login(homeserverInfo.url, user.trim(), secret);
      if (request === signInRequest.current && isSuccessfulAuthResult(result)) {
        onSuccess?.();
      }
    } catch {
      // Error is set in the store
    } finally {
      if (request === signInRequest.current) setPendingSignIn(null);
    }
  };

  const handleSsoLogin = async (idpId: string | null, registration = false) => {
    if (!homeserverInfo || useClientStore.getState().isLoading) return;
    if (registration && !(homeserverInfo.supports_sso && homeserverInfo.sso_oauth_aware_preferred)) return;
    const request = ++signInRequest.current;
    setPendingSignIn({ kind: "sso", idpId });
    setLocalAuthError(null);
    try {
      const result = await loginSso(homeserverInfo.url, idpId, registration);
      if (request === signInRequest.current && isSuccessfulAuthResult(result)) {
        onSuccess?.();
      }
    } catch {
      // Error is set in the store
    } finally {
      if (request === signInRequest.current) setPendingSignIn(null);
    }
  };

  const handleOAuthLogin = async (registration = false) => {
    if (!homeserverInfo?.oauth || useClientStore.getState().isLoading) return;
    if (registration && homeserverInfo.oauth.supports_signup !== true) return;
    const request = ++signInRequest.current;
    setPendingSignIn({ kind: "oauth" });
    setLocalAuthError(null);
    try {
      const result = await loginOAuth(homeserverInfo.url, registration);
      if (request === signInRequest.current && isSuccessfulAuthResult(result)) onSuccess?.();
    } catch {
      if (request === signInRequest.current) setLocalAuthError(t("auth.browserSignIn.failed", {
        defaultValue: "Browser sign-in could not be completed. Please try again or use another sign-in method.",
      }));
    } finally {
      if (request === signInRequest.current) setPendingSignIn(null);
    }
  };

  const cancelBrowserLogin = () => {
    signInRequest.current += 1;
    setPendingSignIn(null);
    resetTransientAuthState();
  };

  const startPasswordReset = () => {
    if (useClientStore.getState().isLoading) return;
    resetTransientAuthState();
    setLocalAuthError(null);
    setAuthMode("reset-password");
    setResetPhase("request");
    setResetEmail("");
    setResetPassword("");
    setResetPasswordConfirm("");
    setResetSid("");
    setResetSubmitUrl(null);
    setResetToken("");
    setResetClientSecret(createClientSecret());
    setResetSendAttempt(1);
  };

  const handleRequestPasswordReset = async () => {
    const email = resetEmail.trim();
    if (!email) {
      setLocalAuthError(t("auth.resetPassword.errors.emailRequired", {
        defaultValue: "Enter the email address for the account.",
      }));
      return;
    }

    setLocalAuthError(null);
    try {
      const result = await requestPasswordResetEmail(
        homeserverInfo?.url ?? homeserverUrl,
        email,
        resetClientSecret,
        resetSendAttempt,
      );
      setResetSid(result.sid);
      setResetSubmitUrl(result.submit_url ?? null);
      setResetToken("");
      setResetPhase(result.submit_url ? "token" : "complete");
      setResetSendAttempt((attempt) => attempt + 1);
    } catch {
      // Error is set in the store
    }
  };

  const handleSubmitPasswordResetToken = async () => {
    const token = resetToken.trim();
    if (!resetSubmitUrl || !resetSid) {
      setLocalAuthError(t("auth.resetPassword.errors.emailNotSent", {
        defaultValue: "Request a reset email before setting a new password.",
      }));
      return;
    }
    if (!token) {
      setLocalAuthError(t("auth.resetPassword.errors.tokenRequired", {
        defaultValue: "Enter the token from the email.",
      }));
      return;
    }

    setLocalAuthError(null);
    try {
      await submitPasswordResetToken(resetSubmitUrl, resetClientSecret, resetSid, token);
      setResetPhase("complete");
    } catch {
      // Error is set in the store
    }
  };

  const handleCompletePasswordReset = async () => {
    if (!resetSid) {
      setLocalAuthError(t("auth.resetPassword.errors.emailNotSent", {
        defaultValue: "Request a reset email before setting a new password.",
      }));
      return;
    }
    if (!resetPassword) {
      setLocalAuthError(t("auth.resetPassword.errors.passwordRequired", {
        defaultValue: "Enter a new password.",
      }));
      return;
    }
    if (!resetPasswordStrength.isStrong) {
      setLocalAuthError(t("auth.resetPassword.errors.weakPassword", {
        defaultValue: "Choose a stronger password.",
      }));
      return;
    }
    if (resetPassword !== resetPasswordConfirm) {
      setLocalAuthError(t("auth.resetPassword.errors.passwordMismatch", {
        defaultValue: "The passwords do not match.",
      }));
      return;
    }

    setLocalAuthError(null);
    try {
      await resetPasswordWithEmailToken(
        homeserverInfo?.url ?? homeserverUrl,
        resetPassword,
        resetClientSecret,
        resetSid,
      );
      setPassword("");
      setResetPassword("");
      setResetPasswordConfirm("");
      setResetPhase("done");
    } catch {
      // Error is set in the store
    }
  };

  const handleOpenHomeserver = () => {
    const origin = getServerOrigin(homeserverInfo?.url ?? homeserverUrl);
    if (origin) {
      openExternalUrl(origin);
    }
  };

  const resetToHomeserver = () => {
    probeRequest.current += 1;
    signInRequest.current += 1;
    setPendingSignIn(null);
    probing.current = false;
    resetTransientAuthState();
    setStep("homeserver");
    setCreatedAccount(null);
    if (authMode === "reset-password") setAuthMode("sign-in");
    setPassword("");
    setResetPassword("");
    setResetPasswordConfirm("");
    setResetToken("");
    setResetSid("");
    setLocalAuthError(null);
  };

  const changeAuthMode = (mode: AuthMode) => {
    probeRequest.current += 1;
    signInRequest.current += 1;
    setPendingSignIn(null);
    probing.current = false;
    resetTransientAuthState();
    setAuthMode(mode);
    setCreatedAccount(null);
    setPassword("");
    setLocalAuthError(null);
  };

  const homeserverOrigin = getServerOrigin(homeserverInfo?.url ?? homeserverUrl);
  const providerPrefersSso = Boolean(homeserverInfo?.supports_sso && homeserverInfo.sso_oauth_aware_preferred);
  const browserSignupAvailable = Boolean(homeserverInfo?.oauth?.supports_signup || providerPrefersSso);
  const oauthSignInAvailable = authMode === "sign-in" && Boolean(homeserverInfo?.oauth);
  const ssoSignInAvailable = authMode === "sign-in" && Boolean(homeserverInfo?.supports_sso);
  const passwordSignInAvailable =
    authMode === "sign-in" && Boolean(homeserverInfo?.supports_password_login);
  const passwordResetAvailable =
    authMode === "reset-password" && Boolean(homeserverInfo?.supports_password_login);
  const passwordButtonVariant =
    (oauthSignInAvailable || (ssoSignInAvailable && homeserverInfo?.sso_oauth_aware_preferred)) ? "outline" : "default";
  const authError = localAuthError ?? error;
  const loginSubtitle = getLoginSubtitle(t, step, authMode);
  const providerSignup = homeserverInfo && (
    <AccountCreationPanel
      supportsRegistration={browserSignupAvailable}
      supportsSignIn={Boolean(homeserverInfo.oauth || homeserverInfo.supports_sso || homeserverInfo.supports_password_login)}
      isLoading={isLoading && (pendingSignIn?.kind === "oauth" || pendingSignIn?.kind === "sso")}
      homeserverOrigin={homeserverOrigin}
      onCreateAccount={() => {
        if (homeserverInfo.oauth?.supports_signup) void handleOAuthLogin(true);
        else void handleSsoLogin(null, true);
      }}
      onOpenHomeserver={handleOpenHomeserver}
      onCancel={cancelBrowserLogin}
    />
  );
  if (qrOpen && qrServer) return (
    <div className="space-y-6">
      {renderHeader(loginSubtitle)}
      <Suspense fallback={<StatusPanel>{t("common.status.loading", { defaultValue: "Loading…" })}</StatusPanel>}>
        <QrLoginFlow rendezvousUrl={qrServer} onClose={() => { setQrOpen(false); }} />
      </Suspense>
    </div>
  );
  return (
    <div className="space-y-6">
      {renderHeader(loginSubtitle)}
      <SsoCleanupNotice />
      {authMode !== "reset-password" && <AuthModeTabs authMode={authMode} onModeChange={changeAuthMode} />}
      {step === "homeserver" && (
        <HomeserverStep
          homeserverUrl={homeserverUrl}
          customServer={customServer}
          authMode={authMode}
          isLoading={isLoading}
          error={authError}
          onChooseCustomServer={() => {
            resetToHomeserver();
            setCustomServer(true);
          }}
          onHomeserverUrlChange={(value) => {
            resetToHomeserver();
            setHomeserverUrl(value);
          }}
          onSubmit={handleProbe}
        />
      )}

      {step === "homeserver" && authMode === "sign-in" && qrServer && getElectronApi() && (
        <Button ref={qrButton} variant="outline" className="h-auto min-h-9 w-full whitespace-normal" disabled={isLoading}
          onClick={() => { resetToHomeserver(); setQrOpen(true); }}>
          {t("auth.qrFlow.previewAction", { defaultValue: "Try QR sign-in (development)" })}
        </Button>
      )}

      {step === "credentials" && (
        <div className="space-y-4">
          <CredentialsServerBadge
            homeserverUrl={homeserverInfo?.url}
            serverName={homeserverInfo?.server_name}
            onChangeHomeserver={() => {
              resetToHomeserver();
              setCustomServer(true);
            }}
          />

          {createdAccount && authMode === "sign-in" && (
            <p role="status" className="text-sm text-muted-foreground">
              {t("auth.tokenRegistration.created", { defaultValue: "Account created as {{userId}}.", userId: createdAccount })}
            </p>
          )}
          {authError && (
            <div role="alert" className="rounded-lg bg-destructive/10 px-4 py-3 text-center text-sm text-destructive">
              {authError}
            </div>
          )}

          {authMode === "sign-in" && !oauthSignInAvailable && !ssoSignInAvailable && !passwordSignInAvailable && (
            <StatusPanel variant="warning">
              {t("auth.noSupportedSignIn", { defaultValue: "This provider does not offer a sign-in method supported by Tungstn yet. Use another server or try again later." })}
            </StatusPanel>
          )}

          {(oauthSignInAvailable || ssoSignInAvailable) && (
            <BrowserSignInSection
              oauthAvailable={oauthSignInAvailable}
              ssoAvailable={ssoSignInAvailable}
              flows={homeserverInfo?.sso_flows ?? []}
              disabled={isLoading}
              pending={isLoading && pendingSignIn?.kind !== "password" ? pendingSignIn : null}
              onLogin={(method) => {
                if (method.kind === "oauth") void handleOAuthLogin();
                else void handleSsoLogin(method.idpId);
              }}
              onCancel={cancelBrowserLogin}
            />
          )}

          {(oauthSignInAvailable || ssoSignInAvailable) && passwordSignInAvailable && <AuthDivider />}

          {passwordSignInAvailable && (
            <PasswordSignInForm
              username={username}
              password={password}
              disabled={isLoading}
              isPending={isLoading && pendingSignIn?.kind === "password"}
              buttonVariant={passwordButtonVariant}
              onUsernameChange={setUsername}
              onPasswordChange={setPassword}
              onSubmit={() => handleLogin(username, password)}
              onStartPasswordReset={startPasswordReset}
            />
          )}

          {passwordResetAvailable && (
            <PasswordResetPanel
              state={{
                phase: resetPhase,
                email: resetEmail,
                token: resetToken,
                password: resetPassword,
                passwordConfirm: resetPasswordConfirm,
                passwordStrength: resetPasswordStrength,
                isLoading,
              }}
              actions={{
                onEmailChange: setResetEmail,
                onTokenChange: setResetToken,
                onPasswordChange: setResetPassword,
                onPasswordConfirmChange: setResetPasswordConfirm,
                onRequestEmail: handleRequestPasswordReset,
                onSubmitToken: handleSubmitPasswordResetToken,
                onComplete: handleCompletePasswordReset,
                onDoneSignIn: () => {
                  setAuthMode("sign-in");
                  setResetPhase("request");
                  setLocalAuthError(null);
                },
              }}
            />
          )}

          {authMode === "create-account" && providerPrefersSso && providerSignup}
          {authMode === "create-account" && homeserverInfo && !providerPrefersSso && (
            <TokenRegistrationPanel
              key={homeserverInfo.url}
              homeserverUrl={homeserverInfo.url}
              hasBrowserSignup={browserSignupAvailable}
              disabled={isLoading}
              onCreated={(userId, secret) => {
                changeAuthMode("sign-in");
                setCreatedAccount(userId);
                setUsername(userId);
                if (homeserverInfo.supports_password_login) void handleLogin(userId, secret);
              }}
            >
              {providerSignup}
            </TokenRegistrationPanel>
          )}

          <AuthBackButton
            isResetMode={authMode === "reset-password"}
            onBackToSignIn={() => {
                setAuthMode("sign-in");
                setLocalAuthError(null);
            }}
            onBackToHomeserver={resetToHomeserver}
          />
        </div>
      )}
    </div>
  );
}
