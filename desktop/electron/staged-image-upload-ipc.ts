import { ipcMain, type IpcMainInvokeEvent } from "electron";
import {
  formatCoreInvokeFailure,
  normalizeInvokeError,
  redactCoreInvokeMessage,
  toCoreInvokeErrorPayload,
} from "./core-invoke-error";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import type { EmoticonUsageWire } from "./preload-api";
import type { SidecarCommandId } from "./sidecar-service";
import { uploadFileGrants } from "./upload-file-ipc";

type EmoticonSidecarCommandId =
  | "create_room_emoticon_pack_file"
  | "update_room_emoticon_pack_file"
  | "create_room_emoticon_file"
  | "update_room_emoticon_file"
  | "create_account_emoticon_pack_file"
  | "update_account_emoticon_pack_file"
  | "create_account_emoticon_file"
  | "update_account_emoticon_file";

type StagedImageSidecarCommandId =
  | EmoticonSidecarCommandId
  | "upload_power_level_tag_icon_file";

interface ParsedEmoticonFileRequest {
  command: EmoticonSidecarCommandId;
  grantId: string;
  payload: Record<string, string | boolean>;
}

interface ParsedRoleIconFileRequest {
  grantId: string;
  payload: Record<string, string | boolean>;
}

interface RegisterStagedImageUploadIpcOptions {
  isDev: boolean;
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
  sidecarInvoke: (
    command: StagedImageSidecarCommandId,
    args: unknown,
  ) => Promise<unknown>;
}

function objectRecord(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(message);
  }
  return value as Record<string, unknown>;
}

function stringField(
  record: Record<string, unknown>,
  key: string,
  message: string,
  options: { allowEmpty?: boolean } = {},
): string {
  const value = record[key];
  if (typeof value !== "string" || (!options.allowEmpty && value.length === 0)) {
    throw new Error(message);
  }
  return value;
}

function parseEmoticonUsage(record: Record<string, unknown>, message: string): EmoticonUsageWire {
  const value = record.usage;
  if (value === "All" || value === "Emoji" || value === "Sticker" || value === "Inherit") {
    return value;
  }
  throw new Error(message);
}

function parseSkipMetadataStripping(
  record: Record<string, unknown>,
  message: string,
): Record<string, boolean> {
  if (
    record.skipMetadataStripping !== undefined
    && typeof record.skipMetadataStripping !== "boolean"
  ) {
    throw new Error(message);
  }
  return record.skipMetadataStripping === true ? { skipMetadataStripping: true } : {};
}

export function parseUploadEmoticonFileArgs(args: unknown): ParsedEmoticonFileRequest {
  const message = "Invalid emoticon file request";
  const record = objectRecord(args, message);
  const kind = stringField(record, "kind", message);
  const clientId = stringField(record, "clientId", message);
  const grantId = stringField(record, "grantId", message);
  const mimeType = stringField(record, "mimeType", message);
  const usage = parseEmoticonUsage(record, message);
  const bypass = parseSkipMetadataStripping(record, message);

  switch (kind) {
    case "create-room-pack":
      return {
        command: "create_room_emoticon_pack_file",
        grantId,
        payload: {
          clientId,
          roomId: stringField(record, "roomId", message),
          name: stringField(record, "name", message),
          usage,
          mimeType,
          ...bypass,
        },
      };
    case "update-room-pack":
      return {
        command: "update_room_emoticon_pack_file",
        grantId,
        payload: {
          clientId,
          roomId: stringField(record, "roomId", message),
          stateKey: stringField(record, "stateKey", message, { allowEmpty: true }),
          name: stringField(record, "name", message),
          usage,
          mimeType,
          ...bypass,
        },
      };
    case "create-room-emoticon":
      return {
        command: "create_room_emoticon_file",
        grantId,
        payload: {
          clientId,
          roomId: stringField(record, "roomId", message),
          stateKey: stringField(record, "stateKey", message, { allowEmpty: true }),
          shortcode: stringField(record, "shortcode", message),
          usage,
          mimeType,
          ...bypass,
        },
      };
    case "update-room-emoticon":
      return {
        command: "update_room_emoticon_file",
        grantId,
        payload: {
          clientId,
          roomId: stringField(record, "roomId", message),
          stateKey: stringField(record, "stateKey", message, { allowEmpty: true }),
          previousShortcode: stringField(record, "previousShortcode", message),
          shortcode: stringField(record, "shortcode", message),
          usage,
          mimeType,
          ...bypass,
        },
      };
    case "create-account-pack":
      return {
        command: "create_account_emoticon_pack_file",
        grantId,
        payload: {
          clientId,
          name: stringField(record, "name", message),
          usage,
          mimeType,
          ...bypass,
        },
      };
    case "update-account-pack":
      return {
        command: "update_account_emoticon_pack_file",
        grantId,
        payload: {
          clientId,
          stateKey: stringField(record, "stateKey", message, { allowEmpty: true }),
          name: stringField(record, "name", message),
          usage,
          mimeType,
          ...bypass,
        },
      };
    case "create-account-emoticon":
      return {
        command: "create_account_emoticon_file",
        grantId,
        payload: {
          clientId,
          stateKey: stringField(record, "stateKey", message, { allowEmpty: true }),
          shortcode: stringField(record, "shortcode", message),
          usage,
          mimeType,
          ...bypass,
        },
      };
    case "update-account-emoticon":
      return {
        command: "update_account_emoticon_file",
        grantId,
        payload: {
          clientId,
          stateKey: stringField(record, "stateKey", message, { allowEmpty: true }),
          previousShortcode: stringField(record, "previousShortcode", message),
          shortcode: stringField(record, "shortcode", message),
          usage,
          mimeType,
          ...bypass,
        },
      };
    default:
      throw new Error(message);
  }
}

export function parseUploadPowerLevelTagIconFileArgs(args: unknown): ParsedRoleIconFileRequest {
  const message = "Invalid role icon file request";
  const record = objectRecord(args, message);
  const bypass = parseSkipMetadataStripping(record, message);
  return {
    grantId: stringField(record, "grantId", message),
    payload: {
      clientId: stringField(record, "clientId", message),
      roomId: stringField(record, "roomId", message),
      mimeType: stringField(record, "mimeType", message),
      ...bypass,
    },
  };
}

function coreInvokeFailurePayload(
  isDev: boolean,
  command: string,
  args: unknown,
  error: unknown,
): unknown {
  const normalized = normalizeInvokeError(error);
  if (isDev) {
    console.warn(formatCoreInvokeFailure(command, args, normalized.message));
  } else {
    console.warn(
      `[core-invoke] ${command} failed: ${redactCoreInvokeMessage(normalized.message, args)}`,
    );
  }
  return toCoreInvokeErrorPayload(error, args);
}

export function registerStagedImageUploadIpc({
  isDev,
  isTrustedIpcSender,
  sidecarInvoke,
}: RegisterStagedImageUploadIpcOptions): void {
  registerAllowedIpcHandler(
    (allowedChannel, listener) => {
      ipcMain.handle(allowedChannel, listener);
    },
    "upload-emoticon-file",
    async (event, args: unknown) => {
      if (!isTrustedIpcSender(event)) {
        throw new Error("Blocked IPC call from untrusted sender");
      }

      let command: SidecarCommandId | "upload-emoticon-file" = "upload-emoticon-file";
      try {
        const parsed = parseUploadEmoticonFileArgs(args);
        command = parsed.command;
        await uploadFileGrants.withFile(
          event.sender.id,
          parsed.grantId,
          "emoticon",
          path => sidecarInvoke(parsed.command, { ...parsed.payload, path }),
        );
        return undefined;
      } catch (error) {
        return coreInvokeFailurePayload(isDev, command, args, error);
      }
    },
  );

  registerAllowedIpcHandler(
    (allowedChannel, listener) => {
      ipcMain.handle(allowedChannel, listener);
    },
    "upload-power-level-tag-icon-file",
    async (event, args: unknown) => {
      if (!isTrustedIpcSender(event)) {
        throw new Error("Blocked IPC call from untrusted sender");
      }

      const command: StagedImageSidecarCommandId = "upload_power_level_tag_icon_file";
      try {
        const parsed = parseUploadPowerLevelTagIconFileArgs(args);
        return await uploadFileGrants.withFile(
          event.sender.id,
          parsed.grantId,
          "role-icon",
          path => sidecarInvoke(command, { ...parsed.payload, path }),
        );
      } catch (error) {
        return coreInvokeFailurePayload(isDev, command, args, error);
      }
    },
  );
}
