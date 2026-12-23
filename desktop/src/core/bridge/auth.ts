import { commands } from "../../generated/bindings";
import type {
  HomeserverInfo,
  LoginResult,
  LogoutOutcome,
  PasswordResetEmailResult,
  SessionRestoreReport,
} from "../types";
import { requireElectronApi } from "../platform/electron-api";
import { invokeCore, unwrap } from "./common";

export async function probeHomeserver(url: string): Promise<HomeserverInfo> {
  return unwrap(await commands.probeHomeserver(url));
}

export async function probeTokenRegistration(url: string): Promise<boolean> {
  return unwrap(await commands.probeTokenRegistration(url));
}

export async function registerWithToken(
  homeserverUrl: string,
  username: string,
  password: string,
  registrationToken: string,
  session: string | null,
) {
  return unwrap(await commands.registerWithToken(homeserverUrl, username, password, registrationToken, session));
}

export async function loginPassword(
  homeserverUrl: string,
  username: string,
  password: string,
): Promise<LoginResult> {
  return unwrap(await commands.loginPassword(homeserverUrl, username, password));
}

export async function loginSso(
  homeserverUrl: string,
  idpId?: string | null,
  signal?: AbortSignal,
  registration = false,
): Promise<LoginResult> {
  const platform = requireElectronApi("SSO login");
  const attemptId = await invokeCore<string>("begin_sso_login");
  let cancellation: Promise<unknown> | null = null;
  const cancel = () => {
    cancellation ??= Promise.allSettled([
      invokeCore<void>("cancel_sso_login", { attemptId }),
      platform.cancelSsoLogin(attemptId),
    ]);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) return "Cancelled";
    const { loginToken } = await platform.loginWithSso({
      attemptId,
      homeserverUrl,
      idpId: idpId ?? null,
      registration,
    });
    if (signal?.aborted) return "Cancelled";
    return unwrap(await commands.loginSsoToken(attemptId, homeserverUrl, loginToken));
  } catch (error) {
    if (signal?.aborted) return "Cancelled";
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    await cancellation;
  }
}

export async function loginOAuth(
  homeserverUrl: string,
  signal?: AbortSignal,
  registration = false,
): Promise<LoginResult> {
  const platform = requireElectronApi("Browser sign-in");
  const attemptId = await invokeCore<string>("begin_oauth_login");
  let cancellation: Promise<unknown> | null = null;
  const cancel = () => {
    cancellation ??= Promise.allSettled([
      invokeCore<void>("cancel_oauth_login", { attemptId }),
      platform.cancelOAuthLogin(attemptId),
    ]);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) return "Cancelled";
    const { callbackUrl } = await platform.loginWithOAuth({
      attemptId,
      homeserverUrl,
      registration,
    });
    if (signal?.aborted) return "Cancelled";
    return unwrap(await commands.completeOAuthLogin(attemptId, callbackUrl));
  } catch (error) {
    if (signal?.aborted) return "Cancelled";
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    await cancellation;
  }
}

export async function requestPasswordResetEmail(
  homeserverUrl: string,
  email: string,
  clientSecret: string,
  sendAttempt: number,
): Promise<PasswordResetEmailResult> {
  return unwrap(
    await commands.requestPasswordResetEmail(
      homeserverUrl,
      email,
      clientSecret,
      sendAttempt,
    ),
  );
}

export async function resetPasswordWithEmailToken(
  homeserverUrl: string,
  newPassword: string,
  clientSecret: string,
  sid: string,
): Promise<void> {
  unwrap(
    await commands.resetPasswordWithEmailToken(
      homeserverUrl,
      newPassword,
      clientSecret,
      sid,
    ),
  );
}

export async function submitPasswordResetToken(
  submitUrl: string,
  clientSecret: string,
  sid: string,
  token: string,
): Promise<void> {
  unwrap(
    await commands.submitPasswordResetToken(
      submitUrl,
      clientSecret,
      sid,
      token,
    ),
  );
}

export async function changePassword(
  clientId: string,
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  await invokeCore<void>("change_password", {
    clientId,
    currentPassword,
    newPassword,
  });
}

export async function logout(clientId: string): Promise<LogoutOutcome> {
  return unwrap(await commands.logout(clientId));
}

export async function isLoggedIn(): Promise<boolean> {
  return commands.isLoggedIn();
}

export async function restoreSessions(): Promise<SessionRestoreReport> {
  const result = unwrap(await commands.restoreSessionsWithStatus());
  // A sidecar predating status reports ignores the flag and returns its account list.
  const report = Array.isArray(result) ? { client_ids: result, needs_retry: false } : result;
  if (!report || typeof report.needs_retry !== "boolean" || !Array.isArray(report.client_ids)
    || ("soft_logout_client_ids" in report && (!Array.isArray(report.soft_logout_client_ids)
      || !report.soft_logout_client_ids.every((id: unknown) => typeof id === "string" && id.length > 0)))
    || !report.client_ids.every((id) => typeof id === "string" && id.length > 0)) {
    throw new Error("Invalid session restore response");
  }
  return report;
}
