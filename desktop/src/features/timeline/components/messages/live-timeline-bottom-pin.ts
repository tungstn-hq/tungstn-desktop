export interface TimelinePlacementScheduler {
    requestFrame(callback: FrameRequestCallback): number;
    cancelFrame(frameId: number): void;
}

const browserTimelinePlacementScheduler: TimelinePlacementScheduler = {
    requestFrame: (callback) => window.requestAnimationFrame(callback),
    cancelFrame: (frameId) => window.cancelAnimationFrame(frameId),
};

/**
 * Places a newly committed live timeline at its SDK-selected destination on
 * frame 1 before reveal, then schedules a non-blocking post-paint follow-up
 * pin so ResizeObserver, font, or media height settlement keeps the viewport
 * anchored while still stuck at bottom.
 */
export class LiveTimelineBottomPin {
    private frameId: number | null = null;
    private requestId = 0;

    public constructor(
        private readonly scheduler: TimelinePlacementScheduler = browserTimelinePlacementScheduler,
    ) {}

    public place(
        scrollToBottom: () => void,
        onPlaced: () => void = () => undefined,
        followUpScrollToBottom: () => void = scrollToBottom,
    ): void {
        this.cancel();
        const requestId = this.requestId;
        scrollToBottom();
        onPlaced();
        if (requestId !== this.requestId) return;
        this.frameId = this.scheduler.requestFrame(() => {
            this.frameId = null;
            if (requestId !== this.requestId) return;
            followUpScrollToBottom();
        });
    }

    public cancel(): void {
        this.requestId += 1;
        if (this.frameId !== null) {
            this.scheduler.cancelFrame(this.frameId);
            this.frameId = null;
        }
    }
}
