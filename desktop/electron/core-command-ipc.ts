import { ClipboardItem, clipboard, ipcMain } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import {
  isRemoteImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
  REMOTE_IMAGE_ERROR_MESSAGES,
  RemoteImageError,
} from "./remote-image-contract";
import { runRemoteImage } from "./remote-image-service";
import {
  formatCoreInvokeFailure,
  hasSensitiveCoreInvokeArgs,
  isExpectedCoreInvokeError,
  isStructuredCommandError,
  normalizeInvokeError,
  redactCoreInvokeMessage,
  toCoreInvokeErrorPayload,
} from "./core-invoke-error";
import { CORE_COMMAND_IDS, type CoreCommandId } from "./core-command-ids";
import { isQrLoginCommand, qrFailureCategory, type QrLoginCommand } from "./qr-login";
import {
  assertAllowedCoreCommandId,
  registerAllowedIpcHandler,
  registerAllowedIpcListener,
} from "./ipc-allowlist";

const GIF_SEARCH_SENSITIVE_COMMANDS = new Set<string>([
  "fetch_gif_search",
  "set_gif_search_api_key",
  "clear_gif_search_api_key",
  "set_gif_search_auth_mode",
  "get_gif_search_auth_status",
]);

interface CoreCommandIpcOptions {
  isDev: boolean;
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  beforeLogin?: () => Promise<void>;
  onLogout: (clientId: string) => void | Promise<void>;
  sidecarInvoke: (command: CoreCommandId, args: unknown) => Promise<unknown>;
  qrLoginInvoke: (event: IpcMainInvokeEvent, command: QrLoginCommand, args: unknown) => Promise<unknown>;
  windowsScreenShareInvoke?: (event: IpcMainInvokeEvent, args: unknown) => Promise<unknown>;
  prepareArgs?: (event: IpcMainInvokeEvent, command: CoreCommandId, args: unknown) => unknown;
}

export function registerCoreCommandIpc(options: CoreCommandIpcOptions): void {
  const assertTrustedIpcSender = (
    event: IpcMainEvent | IpcMainInvokeEvent,
  ): void => {
    if (!options.isTrustedIpcSender(event)) {
      throw new Error("Blocked IPC call from untrusted sender");
    }
  };
  const handleIpc = (
    channel: string,
    listener: Parameters<typeof ipcMain.handle>[1],
  ): void => {
    registerAllowedIpcHandler((allowedChannel, allowedListener) => {
      ipcMain.handle(allowedChannel, allowedListener);
    }, channel, listener);
  };

  registerAllowedIpcListener(
    (allowedChannel, listener) => {
      ipcMain.on(allowedChannel, listener);
    },
    "core-command-ids",
    (event) => {
      if (!options.isTrustedIpcSender(event)) {
        console.warn("[ipc] Blocked core command id request from untrusted sender");
        event.returnValue = [];
        return;
      }
      event.returnValue = CORE_COMMAND_IDS;
    },
  );

  handleIpc(
    "clipboard-write-text",
    async (event, text: unknown) => {
      assertTrustedIpcSender(event);
      if (typeof text !== "string") {
        throw new Error("Clipboard text must be a string");
      }
      await clipboard.writeText(text);
    },
  );

  handleIpc(
    "clipboard-write-image",
    async (event, bytes: unknown) => {
      assertTrustedIpcSender(event);
      if (
        !(bytes instanceof Uint8Array)
        || bytes.byteLength === 0
        || bytes.byteLength > MAX_CLIPBOARD_IMAGE_BYTES
      ) {
        throw new RemoteImageError(
          "input_too_large",
          "Clipboard image must be a non-empty bounded byte buffer",
        );
      }
      let png: Buffer;
      try {
        png = await runRemoteImage({ kind: "clipboard" }, Buffer.from(bytes));
      } catch (error) {
        if (isRemoteImageError(error)) {
          const message = REMOTE_IMAGE_ERROR_MESSAGES[error.code];
          throw new RemoteImageError(error.code, `[${error.code}] ${message}`);
        }
        throw new RemoteImageError(
          "worker_failed",
          `[worker_failed] ${REMOTE_IMAGE_ERROR_MESSAGES.worker_failed}`,
        );
      }
      if (png.length === 0) {
        throw new RemoteImageError(
          "decode_failed",
          "[decode_failed] Could not decode image for clipboard",
        );
      }
      const pngView: Uint8Array<ArrayBuffer> = png.buffer instanceof ArrayBuffer
        ? new Uint8Array(png.buffer, png.byteOffset, png.byteLength)
        : new Uint8Array(png);
      const blob = new Blob([pngView], { type: "image/png" });
      await clipboard.write([new ClipboardItem({ "image/png": blob })]);
    },
  );

  handleIpc(
    "core-invoke",
    async (event, rawCommand: unknown, args: unknown) => {
      assertTrustedIpcSender(event);
      const commandForDiagnostics =
        typeof rawCommand === "string" ? rawCommand : "<invalid>";
      try {
        const command = assertAllowedCoreCommandId(rawCommand);
        if (/login|restore_sessions/.test(command)) await options.beforeLogin?.();
        if (isQrLoginCommand(command)) return await options.qrLoginInvoke(event, command, args);
        if (command === "start_room_voice_screen_share" && options.windowsScreenShareInvoke) {
          return await options.windowsScreenShareInvoke(event, args);
        }
        const preparedArgs = options.prepareArgs ? options.prepareArgs(event, command, args) : args;
        const result = await options.sidecarInvoke(command, preparedArgs);
        if (command === "logout") {
          const clientId = coreArgsClientId(args);
          if (clientId) {
            try { await options.onLogout(clientId); }
            catch {
              if (result && typeof result === "object") return { ...result, local_store: "incomplete" };
              throw new Error("Local account cleanup incomplete");
            }
          }
        }
        return result;
      } catch (error) {
        if (isQrLoginCommand(commandForDiagnostics)) {
          // Even malformed arguments may contain pasted QR bytes or OAuth codes.
          // Do not include arguments, sidecar errors, or exception stacks here.
          console.warn(`[core-invoke] ${commandForDiagnostics} failed (${qrFailureCategory(error)})`);
          return toCoreInvokeErrorPayload(new Error("QR sign-in request could not be completed. Please try again."));
        }
        if (commandForDiagnostics === "fetch_url_preview") {
          // Preview arguments and errors may contain private chat URLs or unlisted tokens.
          // Never log arguments, URLs, or raw error messages in dev or production.
          console.warn("[core-invoke] fetch_url_preview failed");
          return toCoreInvokeErrorPayload(new Error("URL preview request could not be completed."));
        }
        if (GIF_SEARCH_SENSITIVE_COMMANDS.has(commandForDiagnostics)) {
          // Never log GIF search queries, pagination cursors, endpoint URLs, API keys, or raw errors.
          console.warn(`[core-invoke] ${commandForDiagnostics} failed`);
          return toCoreInvokeErrorPayload(
            isStructuredCommandError(error)
              ? error
              : new Error("GIF search request failed."),
          );
        }
        const normalized = normalizeInvokeError(error);
        if (isExpectedCoreInvokeError(commandForDiagnostics, normalized.message, error)) {
          if (options.isDev) {
            console.debug(
              formatCoreInvokeFailure(commandForDiagnostics, args, normalized.message),
            );
          }
          return toCoreInvokeErrorPayload(error, args);
        }
        if (options.isDev) {
          console.warn(
            formatCoreInvokeFailure(commandForDiagnostics, args, normalized.message),
          );
          if (isStructuredCommandError(error)) {
            return toCoreInvokeErrorPayload(error, args);
          }
          if (hasSensitiveCoreInvokeArgs(args)) {
            return toCoreInvokeErrorPayload(error, args);
          }
          throw normalized;
        }
        console.warn(
          `[core-invoke] ${commandForDiagnostics} failed: ${redactCoreInvokeMessage(normalized.message, args)}`,
        );
        return toCoreInvokeErrorPayload(error, args);
      }
    },
  );
}

function coreArgsClientId(args: unknown): string | null {
  if (typeof args !== "object" || args === null) return null;
  const clientId = (args as { clientId?: unknown }).clientId;
  return typeof clientId === "string" && clientId.length > 0 ? clientId : null;
}
