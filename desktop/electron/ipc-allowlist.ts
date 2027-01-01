import type { IpcMain } from "electron";
import { CORE_COMMAND_IDS, type CoreCommandId } from "./core-command-ids";

export const IPC_INVOKE_CHANNELS = [
  "navigation-ready",
  "navigation-ack",
  "draft-read",
  "draft-archive-thread",
  "draft-flush-complete",
  "update-status",
  "update-set-mode",
  "update-check",
  "update-restart",
  "update-releases",
  "draft-recover",
  "draft-write",
  "draft-list",
  "draft-clear-account",
  "core-invoke",
  "upload-attachment-file",
  "prepare-attachment-file",
  "upload-emoticon-file",
  "upload-power-level-tag-icon-file",
  "upload-file-transfer",
  "cancel-attachment-upload",
  "save-avatar-image",
  "list-display-media-sources",
  "release-native-screen-share-sources",
  "list-application-audio-streams",
  "list-native-screen-audio-candidates",
  "prepare-application-audio-capture",
  "release-application-audio-capture",
  "restore-application-audio-default-source",
  "get-display-media-capture-config",
  "set-display-media-capture-mode",
  "set-display-media-source-selection",
  "screen-share-picker-ready",
  "screen-share-picker-refresh",
  "screen-share-picker-refresh-audio",
  "screen-share-picker-confirm",
  "screen-share-picker-cancel",
  "screen-share-picker-stop",
  "get-window-active",
  "get-window-visible",
  "get-window-shortcuts",
  "clipboard-write-text",
  "clipboard-write-image",
  "emergency-kit-export",
  "emergency-kit-cancel",
  "list-bundled-licenses",
  "read-bundled-license",
  "open-external",
  "sso-login",
  "oauth-login",
  "oauth-cancel",
  "sso-cancel",
  "open-input-monitoring-settings",
  "request-microphone-access",
  "request-camera-access",
  "select-audio-file",
  "read-audio-file-as-data-url",
  "load-remote-animated-image",
  "media-thumbnail-register-encrypted-source",
  "media-download-start",
  "media-download-cancel",
  "media-download-active-list",
  "media-download-resumable-list",
  "media-download-discard",
  "media-download-status",
  "media-download-open",
  "media-download-read",
  "media-download-copy-image",
  "media-download-copy-file",
  "read-soundboard-audio",
  "media-download-show",
  "get-system-theme-colors",
  "set-window-theme",
  "reload-external-theme-file",
  "create-external-theme-template",
  "restart-for-window-theme",
  "embed-session-clear",
] as const;

export const IPC_LISTEN_CHANNELS = [
  "renderer-ready",
  "renderer-storage-flush",
  "native-video-cpu-release",
  "native-video-renderer-ready",
  "update-online",
  "renderer-fatal",
  "core-command-ids",
  "notification-main-policy",
  "notification-main-context",
  "app-badge-count",
  "voice-incoming-call-notify",
  "window-minimize",
  "window-maximize",
  "window-close",
  "system-theme-colors-changed",
  "media-download-start-drag",
] as const;

export type IpcInvokeChannel = (typeof IPC_INVOKE_CHANNELS)[number];
export type IpcListenChannel = (typeof IPC_LISTEN_CHANNELS)[number];

type IpcInvokeHandler = Parameters<IpcMain["handle"]>[1];
type IpcHandleRegistrar = (channel: string, listener: IpcInvokeHandler) => void;
type IpcListener = Parameters<IpcMain["on"]>[1];
type IpcListenerRegistrar = (channel: string, listener: IpcListener) => void;

const coreCommandIds = new Set<string>(CORE_COMMAND_IDS);
const ipcInvokeChannels = new Set<string>(IPC_INVOKE_CHANNELS);
const ipcListenChannels = new Set<string>(IPC_LISTEN_CHANNELS);

function describeUnknownValue(value: unknown): string {
  return typeof value === "string" ? value : typeof value;
}

export function isAllowedCoreCommandId(value: unknown): value is CoreCommandId {
  return typeof value === "string" && coreCommandIds.has(value);
}

export function assertAllowedCoreCommandId(value: unknown): CoreCommandId {
  if (isAllowedCoreCommandId(value)) return value;
  throw new Error(`Unknown core command: ${describeUnknownValue(value)}`);
}

export function isKnownIpcInvokeChannel(value: unknown): value is IpcInvokeChannel {
  return typeof value === "string" && ipcInvokeChannels.has(value);
}

export function assertKnownIpcInvokeChannel(value: unknown): IpcInvokeChannel {
  if (isKnownIpcInvokeChannel(value)) return value;
  throw new Error(`Unknown IPC invoke channel: ${describeUnknownValue(value)}`);
}

export function isKnownIpcListenChannel(value: unknown): value is IpcListenChannel {
  return typeof value === "string" && ipcListenChannels.has(value);
}

export function assertKnownIpcListenChannel(value: unknown): IpcListenChannel {
  if (isKnownIpcListenChannel(value)) return value;
  throw new Error(`Unknown IPC listen channel: ${describeUnknownValue(value)}`);
}

export function registerAllowedIpcHandler(
  register: IpcHandleRegistrar,
  channel: string,
  listener: IpcInvokeHandler,
): void {
  register(assertKnownIpcInvokeChannel(channel), listener);
}

export function registerAllowedIpcListener(
  register: IpcListenerRegistrar,
  channel: string,
  listener: IpcListener,
): void {
  register(assertKnownIpcListenChannel(channel), listener);
}
