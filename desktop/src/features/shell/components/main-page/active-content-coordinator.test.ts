import { describe, expect, it } from "vitest";
import { roomPresentationIsPending } from "./active-content-coordinator-model";

describe("roomPresentationIsPending", () => {
    it("holds timeline presentation while the deferred destination differs", () => {
        expect(roomPresentationIsPending(
            { generation: 2, roomId: "!b:example.org" },
            { generation: 1, roomId: "!a:example.org" },
        )).toBe(true);
    });

    it("treats a repeated room with a newer generation as pending", () => {
        expect(roomPresentationIsPending(
            { generation: 3, roomId: "!a:example.org" },
            { generation: 1, roomId: "!a:example.org" },
        )).toBe(true);
    });

    it("never holds navigation away from a room", () => {
        expect(roomPresentationIsPending(
            { generation: 4, roomId: null },
            { generation: 3, roomId: "!a:example.org" },
        )).toBe(false);
    });
});
