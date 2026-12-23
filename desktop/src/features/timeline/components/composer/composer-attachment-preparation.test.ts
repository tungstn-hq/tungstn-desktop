// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { uploadComposerAttachment } from "./composer-send-attachment";

const bridge = vi.hoisted(() => ({
    uploadAttachmentFile: vi.fn(),
    uploadAttachment: vi.fn(),
    cancelAttachmentUpload: vi.fn(async () => {}),
}));

vi.mock("@/core/bridge/rooms", () => bridge);

describe("attachment preparation failures and cancellation", () => {
    beforeEach(() => vi.clearAllMocks());

    it("does not retry a native preparation failure using the original base64 bytes", async () => {
        const failure = { code: "ImagePreparationFailed", message: "Preparation failed" };
        bridge.uploadAttachmentFile.mockRejectedValueOnce(failure);
        const file = new File(["private image bytes"], "image.jpg", { type: "image/jpeg" });
        const read = vi.spyOn(file, "arrayBuffer");
        await expect(uploadComposerAttachment({ clientId: "c", roomId: "r", file })).rejects.toBe(failure);
        expect(read).not.toHaveBeenCalled();
        expect(bridge.uploadAttachment).not.toHaveBeenCalled();
    });

    it("does not start base64 upload when cancelled during file reading", async () => {
        bridge.uploadAttachmentFile.mockResolvedValueOnce(null);
        let finishRead!: (bytes: ArrayBuffer) => void;
        const file = new File(["image"], "image.jpg", { type: "image/jpeg" });
        const read = vi.spyOn(file, "arrayBuffer").mockImplementation(() => new Promise((resolve) => {
            finishRead = resolve;
        }));
        const controller = new AbortController();
        const result = uploadComposerAttachment({ clientId: "c", roomId: "r", file, signal: controller.signal });
        const rejection = expect(result).rejects.toMatchObject({ name: "AbortError" });
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        controller.abort();
        finishRead(new ArrayBuffer(1));
        await rejection;
        expect(bridge.cancelAttachmentUpload).toHaveBeenCalledWith(expect.any(String));
        expect(bridge.uploadAttachment).not.toHaveBeenCalled();
    });

    it("ignores a native upload result after cancellation", async () => {
        let finishUpload!: (result: unknown) => void;
        bridge.uploadAttachmentFile.mockImplementationOnce(() => new Promise((resolve) => {
            finishUpload = resolve;
        }));
        const controller = new AbortController();
        const result = uploadComposerAttachment({
            clientId: "c", roomId: "r", signal: controller.signal,
            file: new File(["image"], "image.jpg", { type: "image/jpeg" }),
        });
        const rejection = expect(result).rejects.toMatchObject({ name: "AbortError" });
        const uploadId = bridge.uploadAttachmentFile.mock.calls[0]?.[5];
        expect(uploadId).toEqual(expect.any(String));
        controller.abort();
        finishUpload({ url: "mxc://example.org/unused" });
        await rejection;
        expect(bridge.cancelAttachmentUpload).toHaveBeenCalledExactlyOnceWith(uploadId);
        expect(bridge.uploadAttachment).not.toHaveBeenCalled();
    });

    it("forwards skipMetadataStripping only when explicitly requested", async () => {
        bridge.uploadAttachmentFile.mockResolvedValueOnce({ url: "mxc://example.org/bypassed" });
        const file = new File(["avif"], "photo.avif", { type: "image/avif" });
        await uploadComposerAttachment({
            clientId: "c",
            roomId: "r",
            file,
            skipMetadataStripping: true,
        });
        expect(bridge.uploadAttachmentFile).toHaveBeenCalledWith(
            "c",
            "r",
            file,
            "photo.avif",
            "image/avif",
            undefined,
            undefined,
            { skipMetadataStripping: true },
        );

        bridge.uploadAttachmentFile.mockResolvedValueOnce(null);
        bridge.uploadAttachment.mockResolvedValueOnce({ url: "mxc://example.org/bypassed-b64" });
        await uploadComposerAttachment({
            clientId: "c",
            roomId: "r",
            file,
            skipMetadataStripping: true,
        });
        expect(bridge.uploadAttachment).toHaveBeenCalledWith(
            "c",
            "r",
            "photo.avif",
            "image/avif",
            "YXZpZg==",
            undefined,
            undefined,
            { skipMetadataStripping: true },
        );
    });
});
