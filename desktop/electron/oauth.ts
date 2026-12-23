import { ipcMain, shell, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { createServer } from "http";
import type { AddressInfo } from "net";
import { callbackPage } from "./auth-callback-page";
import { registerAllowedIpcHandler } from "./ipc-allowlist";

interface LoginRequest {
  attemptId: string;
  homeserverUrl: string;
  registration: boolean;
}

interface Authorization {
  authorization_url: string;
  state: string;
  issuer: string;
}

interface Options {
  prepareLogin: (request: LoginRequest & { redirectUrl: string }) => Promise<unknown>;
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  showMainWindow: () => void;
}

function authorization(value: unknown, redirect: string): Authorization {
  if (typeof value !== "object" || value === null) throw new Error("Invalid browser sign-in response.");
  const data = value as Partial<Authorization>;
  if (typeof data.authorization_url !== "string" || typeof data.state !== "string" || !data.state
    || typeof data.issuer !== "string" || !data.issuer) throw new Error("Invalid browser sign-in response.");
  const url = new URL(data.authorization_url);
  if (url.protocol !== "https:" || url.username || url.password || url.hash
    || url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== data.state
    || url.searchParams.getAll("redirect_uri").length !== 1 || url.searchParams.get("redirect_uri") !== redirect) {
    throw new Error("Invalid browser sign-in response.");
  }
  return data as Authorization;
}

function validResponse(url: URL, pending: Authorization): boolean {
  const fields = url.searchParams;
  const keys = [...fields.keys()];
  return !url.hash && !url.username && !url.password
    && new Set(keys).size === keys.length
    && fields.get("state") === pending.state && fields.get("iss") === pending.issuer
    && (fields.has("code") !== fields.has("error"))
    && (!fields.has("code") || Boolean(fields.get("code")))
    && (!fields.has("error") || Boolean(fields.get("error")))
    && !(fields.has("code") && (fields.has("error_description") || fields.has("error_uri")));
}

/** Native loopback transport only. Core owns SDK state, PKCE and token exchange. */
export class BrowserOAuthService {
  private pending: { attemptId: string; cancel: () => void } | null = null;

  constructor(private readonly options: Options) {}

  registerIpc(): void {
    registerAllowedIpcHandler((channel, handler) => ipcMain.handle(channel, handler), "oauth-login", async (event, raw: unknown) => {
      if (!this.options.isTrustedIpcSender(event)) throw new Error("Blocked IPC call from untrusted sender");
      if (typeof raw !== "object" || raw === null) throw new Error("Invalid browser sign-in request.");
      const request = raw as Partial<LoginRequest>;
      if (typeof request.attemptId !== "string" || !request.attemptId || typeof request.homeserverUrl !== "string"
        || typeof request.registration !== "boolean") throw new Error("Invalid browser sign-in request.");
      return this.run(request as LoginRequest);
    });
    registerAllowedIpcHandler((channel, handler) => ipcMain.handle(channel, handler), "oauth-cancel", (event, id: unknown) => {
      if (!this.options.isTrustedIpcSender(event)) throw new Error("Blocked IPC call from untrusted sender");
      if (typeof id !== "string") throw new Error("Invalid browser sign-in attempt.");
      if (this.pending?.attemptId === id) this.cancelPendingLogin();
    });
  }

  cancelPendingLogin(): void { this.pending?.cancel(); }

  private run(request: LoginRequest): Promise<{ callbackUrl: string }> {
    if (this.pending) throw new Error("A browser sign-in is already in progress.");
    const server = createServer();
    return new Promise((resolve, reject) => {
      let settled = false;
      let listening = false;
      let redirect: URL | null = null;
      let prepared: Authorization | null = null;
      const finish = (result: { callbackUrl: string } | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.pending = null;
        if (listening) server.close();
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      const timeout = setTimeout(() => finish(new Error("Browser sign-in timed out. Please try again.")), 5 * 60 * 1000);
      this.pending = { attemptId: request.attemptId, cancel: () => finish(new Error("Browser sign-in was cancelled.")) };
      server.on("error", () => finish(new Error("Unable to receive browser sign-in. Please try again.")));
      server.on("request", (incoming, response) => {
        if (settled) { callbackPage(response, 410, "Sign-in is no longer pending"); return; }
        let url: URL;
        try {
          if (!redirect || !prepared || incoming.method !== "GET" || incoming.headers.host !== redirect.host
            || !incoming.url?.startsWith("/") || incoming.url.startsWith("//")) throw new Error();
          url = new URL(incoming.url, redirect);
          if (url.origin !== redirect.origin || url.pathname !== redirect.pathname
            || url.searchParams.get("state") !== prepared.state) throw new Error();
        } catch { callbackPage(response, 404, "Not found"); return; }
        if (!prepared || !validResponse(url, prepared)) {
          callbackPage(response, 400, "Sign-in response could not be verified");
          finish(new Error("The browser response could not be verified for this provider. Please retry or use another sign-in method."));
          return;
        }
        callbackPage(response, 200, "Return to Tungstn to finish signing in");
        this.options.showMainWindow();
        finish({ callbackUrl: url.href });
      });
      server.listen(0, "127.0.0.1", () => {
        listening = true;
        if (settled) { server.close(); return; }
        const address = server.address() as AddressInfo | null;
        if (!address) { finish(new Error("Unable to receive browser sign-in.")); return; }
        redirect = new URL(`http://127.0.0.1:${address.port}/oauth/callback`);
        const redirectUrl = redirect.href;
        void (async () => {
          try {
            const result = await this.options.prepareLogin({ ...request, redirectUrl });
            if (settled) return;
            prepared = authorization(result, redirectUrl);
            await shell.openExternal(prepared.authorization_url);
          } catch {
            finish(new Error("Unable to open browser sign-in. Please retry or use another sign-in method."));
          }
        })();
      });
    });
  }
}
