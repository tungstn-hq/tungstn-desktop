// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
    attachmentMimeType,
    attachmentUploadPercent,
    canPreviewImage,
    formatAttachmentSize,
    isAudioAttachment,
} from "./composer-attachments";

describe("composer attachment helpers", () => {
    it("formats attachment byte sizes", () => {
        expect(formatAttachmentSize(512)).toBe("512 B");
        expect(formatAttachmentSize(1536)).toBe("1.5 KB");
        expect(formatAttachmentSize(2 * 1024 * 1024)).toBe("2.0 MB");
        expect(formatAttachmentSize(1024 * 1024 * 1024)).toBe("1.0 GB");
        expect(formatAttachmentSize(Math.round(2.5 * 1024 * 1024 * 1024))).toBe("2.5 GB");
    });

    it("identifies previewable image uploads and skips images over 64 MiB", () => {
        expect(canPreviewImage(new File(["image"], "image.webp", { type: "image/webp" }))).toBe(true);
        expect(canPreviewImage(new File(["text"], "notes.txt", { type: "text/plain" }))).toBe(false);

        const atLimit = new File([], "exact-limit.png", { type: "image/png" });
        Object.defineProperty(atLimit, "size", { value: 64 * 1024 * 1024, configurable: true });
        expect(canPreviewImage(atLimit)).toBe(true);

        const oversizedImage = new File([], "huge.png", { type: "image/png" });
        Object.defineProperty(oversizedImage, "size", { value: 64 * 1024 * 1024 + 1, configurable: true });
        expect(canPreviewImage(oversizedImage)).toBe(false);
    });

    it("normalizes attachment MIME types", () => {
        expect(attachmentMimeType(new File(["audio"], "song.mp3", { type: "audio/mpeg" }))).toBe("audio/mpeg");
        expect(attachmentMimeType(new File(["unknown"], "payload.bin", { type: "" }))).toBe("application/octet-stream");
    });

    it("detects audio attachments from resolved MIME type", () => {
        expect(isAudioAttachment(new File(["audio"], "song.mp3", { type: "audio/mpeg" }))).toBe(true);
        expect(isAudioAttachment(new File(["image"], "image.png", { type: "image/png" }))).toBe(false);
    });

    it("computes upload progress percentages and indeterminate phases", () => {
        expect(attachmentUploadPercent(null)).toBeNull();
        expect(attachmentUploadPercent({ phase: "preparing", bytesSent: 0, totalBytes: 100 })).toBeNull();
        expect(attachmentUploadPercent({ phase: "uploading", bytesSent: 0, totalBytes: 0 })).toBeNull();
        expect(attachmentUploadPercent({ phase: "staging", bytesSent: 25, totalBytes: 100 })).toBe(25);
        expect(attachmentUploadPercent({ phase: "encrypting", bytesSent: 1, totalBytes: 3 })).toBe(33);
        expect(attachmentUploadPercent({ phase: "uploading", bytesSent: 150, totalBytes: 100 })).toBe(100);
        expect(attachmentUploadPercent({ phase: "sending", bytesSent: 0, totalBytes: 0 })).toBe(100);
    });
});
