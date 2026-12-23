import { describe, expect, it, vi } from "vitest";
import {
    LiveTimelineBottomPin,
    type TimelinePlacementScheduler,
} from "./live-timeline-bottom-pin";

function createScheduler() {
    let nextFrameId = 0;
    let nextTaskId = 0;
    const frameCallbacks = new Map<number, FrameRequestCallback>();
    const taskCallbacks = new Map<number, () => void>();
    const scheduler: TimelinePlacementScheduler = {
        requestFrame(callback) {
            const frameId = ++nextFrameId;
            frameCallbacks.set(frameId, callback);
            return frameId;
        },
        cancelFrame(frameId) {
            frameCallbacks.delete(frameId);
        },
        requestTask(callback) {
            const taskId = ++nextTaskId;
            taskCallbacks.set(taskId, callback);
            return taskId;
        },
        cancelTask(taskId) {
            taskCallbacks.delete(taskId);
        },
    };
    return {
        flushFrames() {
            const pending = Array.from(frameCallbacks.values());
            frameCallbacks.clear();
            for (const callback of pending) callback(0);
        },
        flushTasks() {
            const pending = Array.from(taskCallbacks.values());
            taskCallbacks.clear();
            for (const callback of pending) callback();
        },
        scheduler,
    };
}

describe("LiveTimelineBottomPin", () => {
    it("places the live destination immediately and again after the row commit", () => {
        const frames = createScheduler();
        const scrollToBottom = vi.fn();
        const onPlaced = vi.fn();
        const bottomPin = new LiveTimelineBottomPin(frames.scheduler);

        bottomPin.place(scrollToBottom, onPlaced);
        expect(scrollToBottom).not.toHaveBeenCalled();
        frames.flushFrames();
        expect(scrollToBottom).not.toHaveBeenCalled();
        frames.flushTasks();
        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        expect(onPlaced).not.toHaveBeenCalled();

        frames.flushFrames();
        expect(scrollToBottom).toHaveBeenCalledTimes(2);
        expect(onPlaced).toHaveBeenCalledOnce();
    });

    it("invalidates a pending placement when a newer timeline takes ownership", () => {
        const frames = createScheduler();
        const oldTimeline = vi.fn();
        const newTimeline = vi.fn();
        const oldTimelinePlaced = vi.fn();
        const newTimelinePlaced = vi.fn();
        const bottomPin = new LiveTimelineBottomPin(frames.scheduler);

        bottomPin.place(oldTimeline, oldTimelinePlaced);
        bottomPin.place(newTimeline, newTimelinePlaced);
        frames.flushFrames();
        frames.flushTasks();
        frames.flushFrames();

        expect(oldTimeline).not.toHaveBeenCalled();
        expect(newTimeline).toHaveBeenCalledTimes(2);
        expect(oldTimelinePlaced).not.toHaveBeenCalled();
        expect(newTimelinePlaced).toHaveBeenCalledOnce();
    });

    it("does not run its post-commit placement after cancellation", () => {
        const frames = createScheduler();
        const scrollToBottom = vi.fn();
        const onPlaced = vi.fn();
        const bottomPin = new LiveTimelineBottomPin(frames.scheduler);

        bottomPin.place(scrollToBottom, onPlaced);
        frames.flushFrames();
        frames.flushTasks();
        bottomPin.cancel();
        frames.flushFrames();

        expect(scrollToBottom).toHaveBeenCalledTimes(1);
        expect(onPlaced).not.toHaveBeenCalled();
    });
});
