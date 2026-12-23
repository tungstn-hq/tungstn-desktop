export interface TimelinePlacementScheduler {
    requestFrame(callback: FrameRequestCallback): number;
    cancelFrame(frameId: number): void;
    requestTask(callback: () => void): number;
    cancelTask(taskId: number): void;
}

const browserTimelinePlacementScheduler: TimelinePlacementScheduler = {
    requestFrame: (callback) => window.requestAnimationFrame(callback),
    cancelFrame: (frameId) => window.cancelAnimationFrame(frameId),
    requestTask: (callback) => window.setTimeout(callback, 0),
    cancelTask: (taskId) => window.clearTimeout(taskId),
};

/**
 * Places a newly committed live timeline at its SDK-selected destination.
 *
 * The first frame lets the browser lay out newly committed rows. A following
 * task performs the initial placement against clean geometry, and the next
 * frame repeats it after scroll maintenance has observed the new list. A
 * monotonically increasing request id prevents stale placement.
 */
export class LiveTimelineBottomPin {
    private frameId: number | null = null;
    private requestId = 0;
    private taskId: number | null = null;

    public constructor(
        private readonly scheduler: TimelinePlacementScheduler = browserTimelinePlacementScheduler,
    ) {}

    public place(scrollToBottom: () => void, onPlaced: () => void = () => undefined): void {
        this.cancel();
        const requestId = this.requestId;
        this.frameId = this.scheduler.requestFrame(() => {
            this.frameId = null;
            if (requestId !== this.requestId) return;
            this.taskId = this.scheduler.requestTask(() => {
                this.taskId = null;
                if (requestId !== this.requestId) return;
                scrollToBottom();
                this.frameId = this.scheduler.requestFrame(() => {
                    this.frameId = null;
                    if (requestId !== this.requestId) return;
                    scrollToBottom();
                    onPlaced();
                });
            });
        });
    }

    public cancel(): void {
        this.requestId += 1;
        if (this.frameId !== null) {
            this.scheduler.cancelFrame(this.frameId);
            this.frameId = null;
        }
        if (this.taskId !== null) {
            this.scheduler.cancelTask(this.taskId);
            this.taskId = null;
        }
    }
}
