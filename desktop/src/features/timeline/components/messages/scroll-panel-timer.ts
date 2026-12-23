/*
Copyright 2024 New Vector Ltd.
Copyright 2015-2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Tungstn uses the GPL-3.0-only option. See LICENSE and LICENSING.md at the
repository root for the selected license text and attribution.

Derived from Element Web's Timer utility ported inside scroll-panel.tsx
(2026-05-30) and extracted into this standalone module on 2026-06-28.
*/

export class Timer {
    private timerHandle?: number;
    private startTs?: number;
    private deferred!: {
        promise: Promise<void>;
        resolve: () => void;
        reject: (error: Error) => void;
    };

    public constructor(private timeout: number) {
        this.setNotStarted();
    }

    private setNotStarted(): void {
        this.timerHandle = undefined;
        this.startTs = undefined;
        let resolve!: () => void;
        let reject!: (error: Error) => void;
        const promise = new Promise<void>((resolvePromise, rejectPromise) => {
            resolve = resolvePromise;
            reject = rejectPromise;
        }).finally(() => {
            this.timerHandle = undefined;
        });
        this.deferred = { promise, resolve, reject };
    }

    private onTimeout = (): void => {
        const now = Date.now();
        const elapsed = now - this.startTs!;
        if (elapsed >= this.timeout) {
            this.deferred.resolve();
            this.setNotStarted();
        } else {
            const delta = this.timeout - elapsed;
            this.timerHandle = window.setTimeout(this.onTimeout, delta);
        }
    };

    public restart(): Timer {
        if (this.isRunning()) {
            this.startTs = Date.now();
            return this;
        }
        this.startTs = Date.now();
        this.timerHandle = window.setTimeout(this.onTimeout, this.timeout);
        return this;
    }

    public abort(): Timer {
        if (this.isRunning()) {
            clearTimeout(this.timerHandle);
            this.deferred.reject(new Error("Timer was aborted."));
            this.setNotStarted();
        }
        return this;
    }

    public finished(): Promise<void> {
        return this.deferred.promise;
    }

    public isRunning(): boolean {
        return this.timerHandle !== undefined;
    }
}
