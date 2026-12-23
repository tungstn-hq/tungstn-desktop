import {
    MAX_PREVIEW_IMAGE_BYTES,
    PREVIEWABLE_IMAGE_MIME_TYPES,
} from "@/core/platform/upload-files";
import { isTrackerAudioFilename, TRACKER_AUDIO_MIME_TYPE } from "../../model/media-classification";
import type { RoomUploadedAttachment } from "@/generated/bindings";

export type PendingAttachmentErrorCode = "too_large" | "upload_failed" | "unsupported" | "send_failed";

export type AttachmentUploadPhase = "staging" | "preparing" | "encrypting" | "uploading" | "sending";

export interface AttachmentUploadProgressState {
    phase: AttachmentUploadPhase;
    bytesSent: number;
    totalBytes: number;
}

export interface PendingAttachment {
    canSendWithoutMetadata?: boolean;
    error: string | null;
    errorCode: PendingAttachmentErrorCode | null;
    errorLabel: string | null;
    file: File;
    id: string;
    metadataStrippingSkipped?: boolean;
    previewUrl: string | null;
    progress?: AttachmentUploadProgressState | null;
    status: "selected" | "uploading" | "uploaded" | "error";
    uploaded: RoomUploadedAttachment | null;
}

export function attachmentUploadPercent(progress: AttachmentUploadProgressState | null | undefined): number | null {
    if (!progress) return null;
    if (progress.phase === "sending") return 100;
    if (progress.phase === "preparing" || progress.totalBytes <= 0) return null;
    return Math.min(100, Math.max(0, Math.round((progress.bytesSent / progress.totalBytes) * 100)));
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
}

export function formatAttachmentSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function revokePendingAttachment(attachment: PendingAttachment): void {
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
}

export function canPreviewImage(file: File): boolean {
    return file.size <= MAX_PREVIEW_IMAGE_BYTES
        && PREVIEWABLE_IMAGE_MIME_TYPES.has(file.type.toLowerCase());
}

export function attachmentMimeType(file: File): string {
    if (isTrackerAudioFilename(file.name)) return TRACKER_AUDIO_MIME_TYPE;
    return file.type || "application/octet-stream";
}

export function isAudioAttachment(file: File): boolean {
    return attachmentMimeType(file).toLowerCase().startsWith("audio/");
}
