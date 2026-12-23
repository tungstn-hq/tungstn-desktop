import { create } from "zustand";
import type { TFunction } from "i18next";
import { discardUploadGrant } from "@/core/platform/upload-files";
import type { TimelineView } from "@/core/types";
import { checkThreadSubmission, getMediaUploadConfig, sendThreadFile } from "@/core/bridge/rooms";
import {
  canPreviewImage,
  revokePendingAttachment,
  type AttachmentUploadProgressState,
  type PendingAttachment,
} from "../components/composer/composer-attachments";
import { uploadComposerAttachment } from "../components/composer/composer-send-attachment";
import {
  failedUploadAttachmentError, oversizedAttachmentError, type AttachmentErrorDetails,
} from "../components/composer/composer-attachment-errors";
import { resolveMediaUploadConfig } from "./media-upload-config-cache";

type ThreadFileView = TimelineView & { scope: { kind: "thread"; root_event_id: string } };
type Phase = "preview" | "uploading" | "submitting" | "unknown" | "checking" | "failed";

export interface ThreadFile {
  view: ThreadFileView;
  replyTo: string | null;
  attachment: PendingAttachment;
  phase: Phase;
  submissionId: string;
  controller?: AbortController;
}

export const useThreadFiles = create<{ files: Record<string, ThreadFile> }>(() => ({ files: {} }));
export const threadFileKey = ({ clientId, roomId, scope }: ThreadFileView) => JSON.stringify([clientId, roomId, scope.root_event_id]);

// A callback may outlive the pane, a cancelled file, or an entire account session.
function replace(original: ThreadFile, next?: ThreadFile) {
  const key = threadFileKey(original.view);
  if (useThreadFiles.getState().files[key] !== original) return false;
  const files = { ...useThreadFiles.getState().files };
  if (next) files[key] = next;
  else delete files[key];
  useThreadFiles.setState({ files });
  if (original.attachment.previewUrl && original.attachment.previewUrl !== next?.attachment.previewUrl) {
    revokePendingAttachment(original.attachment);
  }
  if (!next) {
    discardUploadGrant(original.attachment.file);
  }
  return true;
}

export function selectThreadFile({ clientId, roomId, scope }: ThreadFileView, file: File, replyTo: string | null) {
  const view: ThreadFileView = { clientId, roomId, scope: { ...scope } };
  const key = threadFileKey(view);
  if (useThreadFiles.getState().files[key]) {
    discardUploadGrant(file);
    return;
  }
  const id = crypto.randomUUID();
  const attachment: PendingAttachment = {
    file,
    id,
    previewUrl: canPreviewImage(file) ? URL.createObjectURL(file) : null,
    uploaded: null,
    status: "selected",
    errorCode: null,
    errorLabel: null,
    error: null,
  };
  useThreadFiles.setState(({ files }) => ({
    files: { ...files, [key]: { view, replyTo, attachment, phase: "preview", submissionId: id } },
  }));
}

export function clearThreadFilePreview(item: ThreadFile) {
  if (!item.attachment.previewUrl) return;
  replace(item, {
    ...item,
    attachment: { ...item.attachment, previewUrl: null },
  });
}

export function removeThreadFile(item: ThreadFile) {
  if (["submitting", "checking", "unknown"].includes(item.phase)) return;
  if (replace(item)) item.controller?.abort();
}

export function clearAccountThreadFiles(clientId: string) {
  for (const item of Object.values(useThreadFiles.getState().files)) {
    if (item.view.clientId === clientId && replace(item)) item.controller?.abort();
  }
}

function fail(
  item: ThreadFile,
  error: AttachmentErrorDetails,
  options?: { skipMetadataStripping?: boolean },
) {
  replace(item, {
    ...item,
    controller: undefined,
    phase: "failed",
    attachment: {
      ...item.attachment,
      canSendWithoutMetadata: !options?.skipMetadataStripping && Boolean(error.canSendWithoutMetadata),
      metadataStrippingSkipped: false,
      progress: null,
      status: "error",
      error: error.message,
      errorCode: error.code,
      errorLabel: error.label,
    },
  });
}

export async function checkThreadFile(item: ThreadFile, t: TFunction) {
  const checking: ThreadFile = { ...item, phase: "checking" };
  if (!replace(item, checking)) return;
  const state = await checkThreadSubmission(item.view, item.submissionId).catch(() => "unknown");
  if (state === "accepted") {
    replace(checking);
  } else if (state === "unsent") {
    // Native has fenced the old UUID. Keep the uploaded media and issue a fresh
    // admission identity only after native has proved the previous one unsent.
    const retry = { ...checking, submissionId: crypto.randomUUID() };
    if (replace(checking, retry)) fail(retry, {
      code: "send_failed", label: t("timeline.thread.fileNotSent", { defaultValue: "File not sent" }),
      message: t("timeline.thread.fileSendFailed", { defaultValue: "Couldn’t send this file to its original thread. Retry sending it here or remove it." }),
    });
  } else {
    replace(checking, { ...checking, phase: "unknown" });
  }
}

export async function sendThreadFileItem(
  item: ThreadFile,
  t: TFunction,
  options?: { skipMetadataStripping?: boolean },
) {
  if (item.phase !== "preview" && item.phase !== "failed") return;
  if (item.attachment.errorCode === "too_large") return;
  const skipMetadataStripping = options?.skipMetadataStripping === true;
  let uploaded = item.attachment.uploaded;
  let current = item;
  if (!uploaded) {
    const controller = new AbortController();
    const key = threadFileKey(item.view);
    const pending: ThreadFile = {
      ...item,
      phase: "uploading",
      controller,
      attachment: {
        ...item.attachment,
        canSendWithoutMetadata: false,
        metadataStrippingSkipped: false,
        progress: null,
        status: "uploading",
        error: null,
        errorLabel: null,
        errorCode: null,
      },
    };
    if (!replace(item, pending)) return;
    current = pending;
    const config = await resolveMediaUploadConfig(
      item.view.clientId,
      () => getMediaUploadConfig(item.view.clientId),
    );
    if (controller.signal.aborted) return;
    const latestBeforeCheck = useThreadFiles.getState().files[key];
    if (!latestBeforeCheck || latestBeforeCheck.submissionId !== pending.submissionId || latestBeforeCheck.phase !== "uploading") return;
    current = latestBeforeCheck;
    const issue = config ? oversizedAttachmentError(item.attachment.file, config, t) : null;
    if (issue) {
      if (issue.code === "too_large") discardUploadGrant(item.attachment.file);
      return fail(current, issue);
    }
    const handleProgress = (progress: AttachmentUploadProgressState) => {
      if (controller.signal.aborted) return;
      const latest = useThreadFiles.getState().files[key];
      if (!latest || latest.submissionId !== pending.submissionId || latest.phase !== "uploading") return;
      const next: ThreadFile = {
        ...latest,
        attachment: { ...latest.attachment, progress },
      };
      if (replace(latest, next)) {
        current = next;
      }
    };
    try {
      uploaded = await uploadComposerAttachment({
        ...item.view,
        threadRootId: item.view.scope.root_event_id,
        file: item.attachment.file,
        signal: controller.signal,
        onProgress: handleProgress,
        ...(skipMetadataStripping ? { skipMetadataStripping: true } : {}),
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      const latestOnError = useThreadFiles.getState().files[key];
      if (!latestOnError || latestOnError.submissionId !== pending.submissionId || latestOnError.phase !== "uploading") return;
      const details = failedUploadAttachmentError(error, t);
      if (details.code === "too_large") discardUploadGrant(item.attachment.file);
      return fail(latestOnError, details, { skipMetadataStripping });
    }
    const latestAfterUpload = useThreadFiles.getState().files[key];
    if (!latestAfterUpload || latestAfterUpload.submissionId !== pending.submissionId || latestAfterUpload.phase !== "uploading") return;
    current = latestAfterUpload;
  }
  const submitting: ThreadFile = {
    ...current,
    phase: "submitting",
    controller: undefined,
    attachment: {
      ...current.attachment,
      uploaded,
      canSendWithoutMetadata: false,
      metadataStrippingSkipped: skipMetadataStripping,
      progress: {
        phase: "sending",
        bytesSent: current.attachment.file.size,
        totalBytes: current.attachment.file.size,
      },
      status: "uploaded",
      error: null,
      errorLabel: null,
      errorCode: null,
    },
  };
  if (!replace(current, submitting)) return;
  try {
    await sendThreadFile(item.view, item.submissionId, uploaded, item.replyTo);
    replace(submitting);
  } catch {
    await checkThreadFile(submitting, t);
  }
}
