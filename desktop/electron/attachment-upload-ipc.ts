import { uploadFileGrants } from "./upload-file-ipc";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import {
  formatCoreInvokeFailure,
  normalizeInvokeError,
  redactCoreInvokeMessage,
  toCoreInvokeErrorPayload,
} from "./core-invoke-error";
import { registerAllowedIpcHandler } from "./ipc-allowlist";

type AttachmentSidecarCommandId = "upload_attachment_file";

interface UploadAttachmentFileArgs {
  clientId: string;
  roomId: string;
  grantId: string;
  filename: string;
  mimeType: string;
  uploadId?: string;
  threadRootId?: string;
  skipMetadataStripping?: boolean;
  retainOnError?: boolean;
}

interface RegisterAttachmentUploadIpcOptions {
  isDev: boolean;
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
  cancelAttachmentUpload: (uploadId: string) => void;
  sidecarInvoke: (
    command: AttachmentSidecarCommandId,
    args: unknown,
  ) => Promise<unknown>;
}

function stringField(
  args: Record<string, unknown>,
  key: keyof UploadAttachmentFileArgs,
  options: { allowEmpty?: boolean } = {},
): string {
  const value = args[key];
  if (
    typeof value !== "string" ||
    (!options.allowEmpty && value.length === 0)
  ) {
    throw new Error("Invalid attachment file request");
  }
  return value;
}

function parseUploadAttachmentFileArgs(args: unknown): UploadAttachmentFileArgs {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("Invalid attachment file request");
  }
  const record = args as Record<string, unknown>;
  if (
    record.skipMetadataStripping !== undefined
    && typeof record.skipMetadataStripping !== "boolean"
  ) {
    throw new Error("Invalid attachment file request");
  }
  if (
    record.retainOnError !== undefined
    && typeof record.retainOnError !== "boolean"
  ) {
    throw new Error("Invalid attachment file request");
  }
  return {
    clientId: stringField(record, "clientId"),
    roomId: stringField(record, "roomId"),
    grantId: stringField(record, "grantId"),
    filename: stringField(record, "filename", { allowEmpty: true }),
    mimeType: stringField(record, "mimeType"),
    ...(record.threadRootId !== undefined ? { threadRootId: stringField(record, "threadRootId") } : {}),
    ...(typeof record.uploadId === "string" ? { uploadId: record.uploadId } : {}),
    ...(record.skipMetadataStripping === true ? { skipMetadataStripping: true } : {}),
    ...(record.retainOnError === true ? { retainOnError: true } : {}),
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

export function registerAttachmentUploadIpc({
  isDev,
  isTrustedIpcSender,
  sidecarInvoke,
  cancelAttachmentUpload,
}: RegisterAttachmentUploadIpcOptions): void {
  registerAllowedIpcHandler(
    (channel, listener) => ipcMain.handle(channel, listener),
    "cancel-attachment-upload",
    (event, uploadId: unknown) => {
      if (!isTrustedIpcSender(event)) throw new Error("Blocked IPC call from untrusted sender");
      if (typeof uploadId !== "string" || uploadId.length > 128) throw new Error("Invalid upload ID");
      cancelAttachmentUpload(uploadId);
    },
  );
  registerAllowedIpcHandler(
    (allowedChannel, listener) => {
      ipcMain.handle(allowedChannel, listener);
    },
    "upload-attachment-file",
    async (event, args: unknown) => {
      if (!isTrustedIpcSender(event)) {
        throw new Error("Blocked IPC call from untrusted sender");
      }

      const command = "upload_attachment_file";
      try {
        const { grantId, retainOnError, ...request } = parseUploadAttachmentFileArgs(args);
        return await uploadFileGrants.withFile(
          event.sender.id,
          grantId,
          "attachment",
          path => sidecarInvoke(command, { ...request, path }),
          { retainOnError: retainOnError === true },
        );
      } catch (error) {
        return coreInvokeFailurePayload(isDev, command, args, error);
      }
    },
  );
}
