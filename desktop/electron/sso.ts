import {
  app,
  ipcMain,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { randomUUID } from "crypto";
import { createServer } from "http";
import type { AddressInfo } from "net";
import path from "path";
import { callbackPage } from "./auth-callback-page";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { registerLinuxSchemeHandler } from "./linux-portal";

export const SSO_REDIRECT_SCHEME = "tungstn";
export const SSO_REDIRECT_MIME_TYPE = `x-scheme-handler/${SSO_REDIRECT_SCHEME}`;

interface BrowserSsoLoginRequest {
  attemptId: string;
  homeserverUrl: string;
  idpId?: string | null;
  registration?: boolean;
}

interface BrowserSsoLoginResult {
  loginToken: string;
}

interface PendingSsoLogin {
  attemptId: string;
  reject: (error: Error) => void;
  resolve: (result: BrowserSsoLoginResult) => void;
  state: string;
}

interface BrowserSsoServiceOptions {
  buildLoginUrl: (request: BrowserSsoLoginRequest & { redirectUrl: string }) => Promise<string>;
  isDev: boolean;
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  linuxPortalDesktopFileName: string;
  showMainWindow: () => void;
}

function secureSsoEndpoint(parsed: URL): boolean {
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]");
  return (parsed.protocol === "https:" || isLocalHttp)
    && !parsed.username && !parsed.password && !parsed.hash;
}

export function validateSsoHomeserverUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (!secureSsoEndpoint(parsed) || parsed.search) {
    throw new Error("Invalid homeserver URL");
  }
  return parsed;
}

function hasUnambiguousCallbackParameters(url: URL): boolean {
  const params = url.searchParams;
  const keys = [...params.keys()];
  return !url.username && !url.password && !url.hash
    && params.getAll("state").length === 1
    && new Set(keys).size === keys.length
    && !(params.has("loginToken") && ["error", "error_description", "error_uri"].some((key) => params.has(key)));
}

function ssoProtocolUrl(state: string): string {
  return `${SSO_REDIRECT_SCHEME}://sso/callback?state=${encodeURIComponent(
    state,
  )}`;
}

export class BrowserSsoService {
  private readonly buildLoginUrl: BrowserSsoServiceOptions["buildLoginUrl"];
  private readonly isDev: boolean;
  private readonly isTrustedIpcSender: (
    event: IpcMainEvent | IpcMainInvokeEvent,
  ) => boolean;
  private readonly linuxPortalDesktopFileName: string;
  private readonly showMainWindow: () => void;
  private pendingLogin: PendingSsoLogin | null = null;
  private protocolRegistrationAttempted = false;
  private protocolRegistered = false;

  constructor(options: BrowserSsoServiceOptions) {
    this.buildLoginUrl = options.buildLoginUrl;
    this.isDev = options.isDev;
    this.isTrustedIpcSender = options.isTrustedIpcSender;
    this.linuxPortalDesktopFileName = options.linuxPortalDesktopFileName;
    this.showMainWindow = options.showMainWindow;
  }

  registerIpc(): void {
    registerAllowedIpcHandler(
      (allowedChannel, listener) => {
        ipcMain.handle(allowedChannel, listener);
      },
      "sso-login",
      async (event, rawRequest: unknown) => {
        if (!this.isTrustedIpcSender(event)) {
          throw new Error("Blocked IPC call from untrusted sender");
        }
        if (
          typeof rawRequest !== "object" ||
          rawRequest === null ||
          typeof (rawRequest as { attemptId?: unknown }).attemptId !== "string" ||
          !(rawRequest as { attemptId: string }).attemptId ||
          typeof (rawRequest as { homeserverUrl?: unknown }).homeserverUrl !==
            "string"
        ) {
          throw new Error("Invalid SSO login request");
        }

        const idpId = (rawRequest as { idpId?: unknown }).idpId;
        if (idpId !== undefined && idpId !== null && typeof idpId !== "string") {
          throw new Error("Invalid SSO provider");
        }
        const registration = (rawRequest as { registration?: unknown }).registration;
        if (registration !== undefined && typeof registration !== "boolean") {
          throw new Error("Invalid SSO registration intent");
        }

        return await this.runBrowserLogin({
          attemptId: (rawRequest as { attemptId: string }).attemptId,
          homeserverUrl: (rawRequest as { homeserverUrl: string }).homeserverUrl,
          idpId: typeof idpId === "string" ? idpId : null,
          registration: registration === true,
        });
      },
    );
    registerAllowedIpcHandler(
      (channel, listener) => { ipcMain.handle(channel, listener); },
      "sso-cancel",
      (event, attemptId: unknown) => {
        if (!this.isTrustedIpcSender(event)) throw new Error("Blocked IPC call from untrusted sender");
        if (typeof attemptId !== "string") throw new Error("Invalid SSO attempt");
        if (this.pendingLogin?.attemptId === attemptId) {
          this.cancelPendingLogin(new Error("SSO login was cancelled."));
        }
      },
    );
  }

  registerProtocolClient(): boolean {
    if (this.protocolRegistrationAttempted) {
      return this.protocolRegistered;
    }
    this.protocolRegistrationAttempted = true;

    try {
      if (this.isDev && process.defaultApp && process.argv[1]) {
        this.protocolRegistered = app.setAsDefaultProtocolClient(
          SSO_REDIRECT_SCHEME,
          process.execPath,
          [path.resolve(process.argv[1])],
        );
      } else {
        this.protocolRegistered = app.setAsDefaultProtocolClient(
          SSO_REDIRECT_SCHEME,
        );
      }
    } catch (error) {
      console.warn("[sso] Failed to register protocol handler:", error);
      this.protocolRegistered = false;
    }

    if (!this.protocolRegistered && process.platform === "linux") {
      this.protocolRegistered = registerLinuxSchemeHandler(
        this.linuxPortalDesktopFileName,
        SSO_REDIRECT_MIME_TYPE,
      );
    }

    if (!this.protocolRegistered) {
      console.warn("[sso] Falling back to localhost callback URL.");
    }

    return this.protocolRegistered;
  }

  findProtocolUrl(argv: string[]): string | null {
    return (
      argv.find((arg) => {
        try {
          return new URL(arg).protocol === `${SSO_REDIRECT_SCHEME}:`;
        } catch {
          return false;
        }
      }) ?? null
    );
  }

  handleProtocolUrl(rawUrl: string): boolean {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return false;
    }

    if (
      parsed.protocol !== `${SSO_REDIRECT_SCHEME}:` ||
      parsed.hostname !== "sso" ||
      parsed.pathname !== "/callback" || parsed.port ||
      !hasUnambiguousCallbackParameters(parsed)
    ) {
      return false;
    }

    const state = parsed.searchParams.get("state");
    if (!state || !this.pendingLogin || this.pendingLogin.state !== state) {
      return false;
    }

    const loginToken = parsed.searchParams.get("loginToken");
    if (!loginToken) {
      this.pendingLogin.reject(new Error("Browser sign-in was not completed."));
      this.showMainWindow();
      return true;
    }

    this.pendingLogin.resolve({ loginToken });
    this.showMainWindow();
    return true;
  }

  cancelPendingLogin(error: Error): void {
    this.pendingLogin?.reject(error);
    this.pendingLogin = null;
  }

  private runBrowserLogin(
    request: BrowserSsoLoginRequest,
  ): Promise<BrowserSsoLoginResult> {
    if (this.pendingLogin) {
      throw new Error("An SSO login is already in progress.");
    }

    validateSsoHomeserverUrl(request.homeserverUrl);
    const state = randomUUID();
    const useProtocolCallback = this.registerProtocolClient();
    const callbackPath = "/sso/callback";
    const server = createServer();

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeout: NodeJS.Timeout | null = null;
      let localServerListening = false;
      let listenerUrl: URL | null = null;

      const finish = (
        mode: "resolve" | "reject",
        value: BrowserSsoLoginResult | Error,
      ) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        this.pendingLogin = null;
        if (localServerListening) server.close();
        if (mode === "resolve") {
          resolve(value as BrowserSsoLoginResult);
        } else {
          reject(value);
        }
      };

      timeout = setTimeout(() => {
        finish("reject", new Error("SSO login timed out."));
      }, 5 * 60 * 1000);

      this.pendingLogin = {
        attemptId: request.attemptId,
        state,
        resolve: (result) => finish("resolve", result),
        reject: (error) => finish("reject", error),
      };

      const openBrowser = async (redirectUrl: string) => {
        try {
          const ssoUrl = await this.buildLoginUrl({
            ...request,
            idpId: request.idpId?.trim() || null,
            redirectUrl,
          });
          // Core URL preparation can finish after Cancel, timeout, or a newer
          // handoff. Never open a browser for that retired native attempt.
          if (settled) return;
          const target = new URL(ssoUrl);
          if (!secureSsoEndpoint(target) || target.origin !== new URL(request.homeserverUrl).origin
            || target.searchParams.getAll("redirectUrl").length !== 1 || target.searchParams.get("redirectUrl") !== redirectUrl) {
            throw new Error("Blocked SSO URL");
          }
          await shell.openExternal(ssoUrl);
        } catch (error) {
          finish(
            "reject",
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      };

      if (useProtocolCallback) {
        void openBrowser(ssoProtocolUrl(state));
        return;
      }

      server.on("request", (incoming, response) => {
        if (settled) {
          callbackPage(response, 410, "Sign-in is no longer pending");
          return;
        }
        let requestUrl: URL;
        try {
          if (!listenerUrl || incoming.headers.host !== listenerUrl.host
            || !incoming.url?.startsWith("/") || incoming.url.startsWith("//")) throw new Error();
          requestUrl = new URL(incoming.url, listenerUrl);
        } catch {
          callbackPage(response, 404, "Not found");
          return;
        }
        if (
          incoming.method !== "GET" || requestUrl.origin !== listenerUrl.origin ||
          requestUrl.pathname !== callbackPath ||
          !hasUnambiguousCallbackParameters(requestUrl) ||
          requestUrl.searchParams.get("state") !== state
        ) {
          callbackPage(response, 404, "Not found");
          return;
        }

        const loginToken = requestUrl.searchParams.get("loginToken");
        if (!loginToken) {
          callbackPage(response, 400, "Sign-in was not completed");
          finish("reject", new Error("Browser sign-in was not completed."));
          return;
        }

        callbackPage(response, 200, "Sign-in completed");
        this.showMainWindow();
        finish("resolve", { loginToken });
      });

      server.on("error", (error) => {
        finish(
          "reject",
          error instanceof Error ? error : new Error(String(error)),
        );
      });

      server.listen(0, "127.0.0.1", () => {
        try {
          localServerListening = true;
          if (settled) {
            server.close();
            return;
          }
          const address = server.address() as AddressInfo | null;
          if (!address) {
            throw new Error("Failed to start SSO callback listener.");
          }
          const redirectUrl = `http://127.0.0.1:${address.port}${callbackPath}?state=${encodeURIComponent(
            state,
          )}`;
          listenerUrl = new URL(redirectUrl);
          void openBrowser(redirectUrl);
        } catch (error) {
          finish(
            "reject",
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      });
    });
  }
}
