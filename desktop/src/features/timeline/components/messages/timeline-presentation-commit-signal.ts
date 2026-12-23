const DEFAULT_COMMIT_WAIT_TIMEOUT_MS = 120;

type CommitWaitTimer = ReturnType<typeof setTimeout>;

interface CommitWaiter {
    baselineVersion: number;
    resolve: () => void;
    timer: CommitWaitTimer | null;
}

export interface TimelinePresentationCommitSignal {
    dispose: () => void;
    markCommitted: () => void;
    snapshot: () => number;
    waitForCommitAfter: (baselineVersion: number, timeoutMs?: number) => Promise<void>;
}

/**
 * Coordinates pagination with the React layout commit that presents its rows.
 * The timeout is only a no-change escape hatch; normal progress is driven by
 * the explicit markCommitted call from the timeline presentation boundary.
 */
export function createTimelinePresentationCommitSignal(): TimelinePresentationCommitSignal {
    let disposed = false;
    let version = 0;
    const waiters = new Set<CommitWaiter>();

    const settle = (waiter: CommitWaiter) => {
        if (!waiters.delete(waiter)) return;
        if (waiter.timer !== null) clearTimeout(waiter.timer);
        waiter.resolve();
    };

    return {
        dispose: () => {
            disposed = true;
            for (const waiter of Array.from(waiters)) settle(waiter);
        },
        markCommitted: () => {
            if (disposed) return;
            version += 1;
            for (const waiter of Array.from(waiters)) {
                if (waiter.baselineVersion < version) settle(waiter);
            }
        },
        snapshot: () => version,
        waitForCommitAfter: (baselineVersion, timeoutMs = DEFAULT_COMMIT_WAIT_TIMEOUT_MS) => {
            if (disposed || version > baselineVersion) return Promise.resolve();

            return new Promise<void>((resolve) => {
                const waiter: CommitWaiter = {
                    baselineVersion,
                    resolve,
                    timer: null,
                };
                waiters.add(waiter);
                waiter.timer = setTimeout(() => settle(waiter), timeoutMs);
            });
        },
    };
}
