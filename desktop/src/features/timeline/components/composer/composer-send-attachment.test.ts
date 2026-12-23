import type { RoomUploadedAttachment } from "@/generated/bindings";
import { beforeEach, describe, expect, it, vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
    sendUploadedAttachment: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
    sendUploadedAttachment: (...args: unknown[]) => bridgeMocks.sendUploadedAttachment(...args),
}));

import { sendComposerUploadedAttachment } from "./composer-send-attachment";

const attachment: RoomUploadedAttachment = {
    filename: "photo.png",
    mime_type: "image/png",
    size: 5,
    source_json: null,
    url: "mxc://example.org/photo.png",
};

describe("sendComposerUploadedAttachment", () => {
    beforeEach(() => {
        bridgeMocks.sendUploadedAttachment.mockReset();
    });

    it("refreshes the timeline after a direct closed-timeline send", async () => {
        bridgeMocks.sendUploadedAttachment.mockResolvedValue("$event");
        const onMessageSent = vi.fn();
        const openTimeline = vi.fn(async () => { expect(onMessageSent).toHaveBeenCalledOnce(); });

        await expect(sendComposerUploadedAttachment({
            clientId: "client",
            roomId: "!room:example.com",
            attachment,
            replyToEventId: null,
            openTimeline,
            onMessageSent,
        })).resolves.toBe("$event");

        expect(bridgeMocks.sendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            attachment,
            null,
        );
        expect(openTimeline).toHaveBeenCalledOnce();
        expect(openTimeline).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            { forceRefresh: true },
        );
    });

    it("does not refresh when the open timeline owns the local echo", async () => {
        bridgeMocks.sendUploadedAttachment.mockResolvedValue("");
        const openTimeline = vi.fn().mockResolvedValue(undefined);
        const onMessageSent = vi.fn();

        await expect(sendComposerUploadedAttachment({
            clientId: "client",
            roomId: "!room:example.com",
            attachment,
            replyToEventId: "$reply",
            openTimeline,
            onMessageSent,
        })).resolves.toBe("");

        expect(bridgeMocks.sendUploadedAttachment).toHaveBeenCalledWith(
            "client",
            "!room:example.com",
            attachment,
            "$reply",
        );
        expect(openTimeline).not.toHaveBeenCalled();
        expect(onMessageSent).toHaveBeenCalledOnce();
    });

    it("does not report a failed send as accepted", async () => {
        bridgeMocks.sendUploadedAttachment.mockRejectedValue(new Error("offline"));
        const onMessageSent = vi.fn();
        await expect(sendComposerUploadedAttachment({
            clientId: "client",
            roomId: "!room:example.com",
            attachment,
            replyToEventId: null,
            openTimeline: vi.fn(),
            onMessageSent,
        })).rejects.toThrow("offline");
        expect(onMessageSent).not.toHaveBeenCalled();
    });
});
