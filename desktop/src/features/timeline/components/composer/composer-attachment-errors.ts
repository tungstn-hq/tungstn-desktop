import type { TFunction } from "i18next";
import { CoreCommandError } from "@/core/bridge/common";
import { canBypassImageMetadataStripping } from "@/core/bridge/image-preparation-errors";
import type { MediaUploadConfig } from "@/generated/bindings";
import {
    formatAttachmentSize,
    type PendingAttachmentErrorCode,
    type PendingAttachment,
} from "./composer-attachments";

export interface AttachmentErrorDetails {
    canSendWithoutMetadata?: boolean;
    code: PendingAttachmentErrorCode;
    label: string;
    message: string;
}

function attachmentDisplayName(file: File): string {
    return file.name.trim() || "attachment";
}

export function attachmentErrorSummary(attachments: PendingAttachment[], t: TFunction): string | null {
    const failedAttachments = attachments.filter((attachment) => attachment.error);
    if (failedAttachments.length === 0) return null;
    if (failedAttachments.length === 1) return failedAttachments[0]?.error ?? null;
    return String(t("timeline.composer.attachments.errors.multipleFailed", {
        count: failedAttachments.length,
        defaultValue: "{{count}} attachments couldn't be uploaded. Review the failed files below.",
    }));
}

export function oversizedAttachmentError(
    file: File,
    config: MediaUploadConfig,
    t: TFunction,
): AttachmentErrorDetails | null {
    if (file.size <= config.maxUploadBytes) return null;
    return {
        code: "too_large",
        label: String(t("timeline.composer.attachments.errors.tooLargeLabel", {
            defaultValue: "Too large",
        })),
        message: String(t("timeline.composer.attachments.errors.tooLarge", {
            defaultValue: "{{name}} is too large. Maximum upload file size is {{max}}, file size is {{current}}.",
            name: attachmentDisplayName(file),
            max: formatAttachmentSize(config.maxUploadBytes),
            current: formatAttachmentSize(file.size),
        })),
    };
}

export function failedUploadAttachmentError(error: unknown, t: TFunction): AttachmentErrorDetails {
    if (error instanceof CoreCommandError && error.code?.startsWith("Image")) {
        return {
            canSendWithoutMetadata: canBypassImageMetadataStripping(error.code, { allowTooLarge: true }),
            code: "upload_failed",
            label: String(t("uploads.images.preparationFailedLabel", { defaultValue: "Image not uploaded" })),
            message: error.message,
        };
    }
    if (error instanceof CoreCommandError && error.code === "MatrixTooLarge") {
        return {
            code: "too_large",
            label: String(t("timeline.composer.attachments.errors.tooLargeLabel", {
                defaultValue: "Too large",
            })),
            message: error.message,
        };
    }

    return {
        code: "upload_failed",
        label: String(t("timeline.composer.attachments.errors.uploadFailedLabel", {
            defaultValue: "Upload failed",
        })),
        message: String(t("timeline.composer.attachments.errors.uploadFailed", {
            defaultValue: "Failed to upload attachment.",
        })),
    };
}
