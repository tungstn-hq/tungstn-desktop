import {
    hasUploadGrant,
    MAX_PREVIEW_IMAGE_BYTES,
    PREVIEWABLE_IMAGE_MIME_TYPES,
} from "@/core/platform/upload-files";
import type { PreparedAttachmentPreview } from "@/core/bridge/rooms";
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
    errorStage?: "prepare" | "upload" | "send" | null;
    file: File;
    id: string;
    metadataStrippingSkipped?: boolean;
    prepared?: PreparedAttachmentPreview | null;
    previewUrl: string | null;
    progress?: AttachmentUploadProgressState | null;
    status: "selected" | "preparing" | "uploading" | "uploaded" | "error";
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

function startsWithBytes(bytes: Uint8Array, prefix: number[]): boolean {
    if (bytes.length < prefix.length) return false;
    for (let i = 0; i < prefix.length; i++) {
        if (bytes[i] !== prefix[i]) return false;
    }
    return true;
}

const BMFF_IMAGE_BRANDS = new Set([
    "avif", "avis", "heic", "heix", "hevc", "hevx", "heim", "heis",
    "hevm", "hevs", "mif1", "msf1", "miaf", "avci", "avcs", "crx ",
]);

function hasKnownImageMagic(bytes: Uint8Array): boolean {
    if (bytes.length < 2) return false;
    if (startsWithBytes(bytes, [0xff, 0xd8])) return true; // JPEG
    if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47])) return true; // PNG
    if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61])) return true; // GIF87a
    if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return true; // GIF89a
    if (startsWithBytes(bytes, [0x42, 0x4d])) return true; // BMP
    if (startsWithBytes(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWithBytes(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return true; // TIFF
    if (startsWithBytes(bytes, [0x38, 0x42, 0x50, 0x53])) return true; // PSD
    if (startsWithBytes(bytes, [0xff, 0x0a])) return true; // JXL codestream
    if (
        bytes.length >= 12
        && startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46])
        && bytes[8] === 0x57
        && bytes[9] === 0x45
        && bytes[10] === 0x42
        && bytes[11] === 0x50
    ) {
        return true; // WebP
    }
    if (
        bytes.length >= 12
        && bytes[4] === 0x66
        && bytes[5] === 0x74
        && bytes[6] === 0x79
        && bytes[7] === 0x70
    ) {
        const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
        const limit = boxSize >= 16 ? Math.min(boxSize, bytes.length) : bytes.length;
        const readBrand = (offset: number) => String.fromCharCode(
            bytes[offset]!,
            bytes[offset + 1]!,
            bytes[offset + 2]!,
            bytes[offset + 3]!,
        );
        if (BMFF_IMAGE_BRANDS.has(readBrand(8))) return true;
        for (let offset = 16; offset + 4 <= limit; offset += 4) {
            if (BMFF_IMAGE_BRANDS.has(readBrand(offset))) return true;
        }
    }
    return false;
}

export async function shouldPrepareAttachmentLocally(file: File): Promise<boolean> {
    if (hasUploadGrant(file)) return true;
    if (file.size > MAX_PREVIEW_IMAGE_BYTES) return false;
    const mime = attachmentMimeType(file).toLowerCase();
    if (mime.startsWith("image/")) return true;
    if (file.type && mime !== "application/octet-stream") return false;
    try {
        const buffer = await file.slice(0, 64).arrayBuffer();
        return hasKnownImageMagic(new Uint8Array(buffer));
    } catch {
        return false;
    }
}
