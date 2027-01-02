import { describe, expect, it, vi } from "vitest";
import {
    LiveTimelineBottomPin,
    type TimelinePlacementScheduler,
} from "./live-timeline-bottom-pin";

function createScheduler() {
    let nextFrameId = 0;
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    const scheduler: TimelinePlacementScheduler = {
        requestFrame(callback) {
            const frameId = ++nextFrameId;
            frameCallbacks.set(frameId, callback);
            return frameId;
        },
        cancelFrame(frameId) {
            frameCallbacks.delete(frameId);
        },
    };
    return {
        flushFrames() {
            const pending = Array.from(frameCallbacks.values());
            frameCallbacks.clear();
            for (const callback of pending) callback(0);
        },
        pendingFrameCount() {
            return frameCallbacks.size;
        },
        scheduler,
    };
}

describe("LiveTimelineBottomPin", () => {
    it("places the live destination synchronously on frame 1 and runs one non-blocking follow-up frame", () => {
        const frames = createScheduler();
        const scrollToBottom = vi.fn();
        const followUpScrollToBottom = vi.fn();
        const onPlaced = vi.fn();
        const bottomPin = new LiveTimelineBottomPin(frames.scheduler);

        bottomPin.place(scrollToBottom, onPlaced, followUpScrollToBottom);
        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        expect(onPlaced).toHaveBeenCalledOnce();
        expect(followUpScrollToBottom).not.toHaveBeenCalled();
        expect(frames.pendingFrameCount()).toBe(1);

        frames.flushFrames();
        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        expect(followUpScrollToBottom).toHaveBeenCalledTimes(1);
        expect(onPlaced).toHaveBeenCalledOnce();
        expect(frames.pendingFrameCount()).toBe(0);

        frames.flushFrames();
        expect(followUpScrollToBottom).toHaveBeenCalledTimes(1);
    });

    it("invalidates a pending follow-up frame when a newer timeline takes ownership", () => {
        const frames = createScheduler();
        const oldTimeline = vi.fn();
        const oldFollowUp = vi.fn();
        const newTimeline = vi.fn();
        const newFollowUp = vi.fn();
        const oldTimelinePlaced = vi.fn();
        const newTimelinePlaced = vi.fn();
        const bottomPin = new LiveTimelineBottomPin(frames.scheduler);

        bottomPin.place(oldTimeline, oldTimelinePlaced, oldFollowUp);
        bottomPin.place(newTimeline, newTimelinePlaced, newFollowUp);
        frames.flushFrames();

        expect(oldTimeline).toHaveBeenCalledTimes(1);
        expect(oldTimelinePlaced).toHaveBeenCalledOnce();
        expect(oldFollowUp).not.toHaveBeenCalled();
        expect(newTimeline).toHaveBeenCalledTimes(1);
        expect(newFollowUp).toHaveBeenCalledTimes(1);
        expect(newTimelinePlaced).toHaveBeenCalledOnce();
    });

    it("does not run its post-paint follow-up placement after cancellation", () => {
        const frames = createScheduler();
        const scrollToBottom = vi.fn();
        const followUpScrollToBottom = vi.fn();
        const onPlaced = vi.fn();
        const bottomPin = new LiveTimelineBottomPin(frames.scheduler);

        bottomPin.place(scrollToBottom, onPlaced, followUpScrollToBottom);
        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        expect(onPlaced).toHaveBeenCalledOnce();

        bottomPin.cancel();
        frames.flushFrames();

        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        expect(followUpScrollToBottom).not.toHaveBeenCalled();
    });

    it("does not schedule a follow-up frame when onPlaced cancels synchronously", () => {
        const frames = createScheduler();
        const scrollToBottom = vi.fn();
        const followUpScrollToBottom = vi.fn();
        const bottomPin = new LiveTimelineBottomPin(frames.scheduler);

        bottomPin.place(scrollToBottom, () => bottomPin.cancel(), followUpScrollToBottom);
        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        expect(frames.pendingFrameCount()).toBe(0);

        frames.flushFrames();
        expect(followUpScrollToBottom).not.toHaveBeenCalled();
    });
});
