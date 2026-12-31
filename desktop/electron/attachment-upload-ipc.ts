import { uploadFileGrants } from "./upload-file-ipc";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import {
  formatCoreInvokeFailure,
  normalizeInvokeError,
  redactCoreInvokeMessage,
  toCoreInvokeErrorPayload,
} from "./core-invoke-error";
import { registerAllowedIpcHandler } from "./ipc-allowlist";

type AttachmentSidecarCommandId = "upload_attachment_file" | "prepare_attachment_file";

interface PrepareAttachmentFileArgs {
  grantId: string;
  mimeType: string;
  uploadId?: string;
  retainOnError?: boolean;
}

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

const MAX_UPLOAD_ID_LENGTH = 128;
const MAX_MIME_TYPE_LENGTH = 256;

function stringField(
  args: Record<string, unknown>,
  key: keyof UploadAttachmentFileArgs | keyof PrepareAttachmentFileArgs,
  options: { allowEmpty?: boolean; maxLength?: number } = {},
): string {
  const value = args[key];
  if (
    typeof value !== "string"
    || (!options.allowEmpty && value.length === 0)
    || (options.maxLength !== undefined && value.length > options.maxLength)
  ) {
    throw new Error("Invalid attachment file request");
  }
  return value;
}

function optionalUploadIdField(args: Record<string, unknown>): string | undefined {
  const value = args.uploadId;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_UPLOAD_ID_LENGTH) {
    throw new Error("Invalid attachment file request");
  }
  return value;
}

function parsePrepareAttachmentFileArgs(args: unknown): PrepareAttachmentFileArgs {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("Invalid attachment file request");
  }
  const record = args as Record<string, unknown>;
  if (
    record.retainOnError !== undefined
    && typeof record.retainOnError !== "boolean"
  ) {
    throw new Error("Invalid attachment file request");
  }
  const uploadId = optionalUploadIdField(record);
  return {
    grantId: stringField(record, "grantId"),
    mimeType: stringField(record, "mimeType", { maxLength: MAX_MIME_TYPE_LENGTH }),
    ...(uploadId !== undefined ? { uploadId } : {}),
    ...(record.retainOnError === true ? { retainOnError: true } : {}),
  };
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
  const uploadId = optionalUploadIdField(record);
  return {
    clientId: stringField(record, "clientId"),
    roomId: stringField(record, "roomId"),
    grantId: stringField(record, "grantId"),
    filename: stringField(record, "filename", { allowEmpty: true }),
    mimeType: stringField(record, "mimeType", { maxLength: MAX_MIME_TYPE_LENGTH }),
    ...(record.threadRootId !== undefined ? { threadRootId: stringField(record, "threadRootId") } : {}),
    ...(uploadId !== undefined ? { uploadId } : {}),
    ...(record.skipMetadataStripping === true ? { skipMetadataStripping: true } : {}),
    ...(record.retainOnError === true ? { retainOnError: true } : {}),
  };
}

function sanitizeLocalGrantError(error: unknown): unknown {
  if (error instanceof Error && "errno" in error && "syscall" in error) {
    return new Error("Staged upload file is unavailable");
  }
  return error;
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
        return coreInvokeFailurePayload(isDev, command, args, sanitizeLocalGrantError(error));
      }
    },
  );
  registerAllowedIpcHandler(
    (allowedChannel, listener) => {
      ipcMain.handle(allowedChannel, listener);
    },
    "prepare-attachment-file",
    async (event, args: unknown) => {
      if (!isTrustedIpcSender(event)) {
        throw new Error("Blocked IPC call from untrusted sender");
      }

      const command = "prepare_attachment_file";
      try {
        const { grantId, retainOnError, ...request } = parsePrepareAttachmentFileArgs(args);
        return await uploadFileGrants.withFile(
          event.sender.id,
          grantId,
          "attachment",
          path => sidecarInvoke(command, { ...request, path }),
          { retainOnSuccess: true, retainOnError: retainOnError === true },
        );
      } catch (error) {
        return coreInvokeFailurePayload(isDev, command, args, sanitizeLocalGrantError(error));
      }
    },
  );
}
