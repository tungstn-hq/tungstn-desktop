import { afterEach, describe, expect, it, vi } from "vitest";
import { createTimelinePresentationCommitSignal } from "./timeline-presentation-commit-signal";

afterEach(() => {
    vi.useRealTimers();
});

describe("createTimelinePresentationCommitSignal", () => {
    it("settles a waiter only after a newer presentation commit", async () => {
        const signal = createTimelinePresentationCommitSignal();
        const baseline = signal.snapshot();
        let settled = false;
        const pending = signal.waitForCommitAfter(baseline).then(() => {
            settled = true;
        });

        await Promise.resolve();
        expect(settled).toBe(false);

        signal.markCommitted();
        await pending;
        expect(settled).toBe(true);
    });

    it("settles immediately when the requested commit already happened", async () => {
        const signal = createTimelinePresentationCommitSignal();
        const baseline = signal.snapshot();
        signal.markCommitted();

        await expect(signal.waitForCommitAfter(baseline)).resolves.toBeUndefined();
    });

    it("uses a timeout only as a no-change escape hatch", async () => {
        vi.useFakeTimers();
        const signal = createTimelinePresentationCommitSignal();
        const pending = signal.waitForCommitAfter(signal.snapshot(), 50);

        await vi.advanceTimersByTimeAsync(49);
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(settled).toBe(true);
    });

    it("settles pending waiters when disposed", async () => {
        const signal = createTimelinePresentationCommitSignal();
        const pending = signal.waitForCommitAfter(signal.snapshot());

        signal.dispose();

        await expect(pending).resolves.toBeUndefined();
    });
});
