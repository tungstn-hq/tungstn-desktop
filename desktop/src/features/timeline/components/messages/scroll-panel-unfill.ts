/*
Copyright 2024 New Vector Ltd.
Copyright 2015-2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Tungstn uses the GPL-3.0-only option. See LICENSE and LICENSING.md at the
repository root for the selected license text and attribution.

Contains portions derived from Element Web's ScrollPanel unfill logic ported
in scroll-panel.tsx (2026-05-30), extracted on 2026-06-28 and extended with
Tungstn's viewport safety guard and idle-flush scheduling.
*/

import {
    firstScrollToken,
    isUnfillMarkerSafelyOutsideViewport,
    markTimelinePerformance,
} from "./scroll-panel-model";

const UNFILL_REQUEST_DEBOUNCE_MS = 200;
const UNFILL_VIEWPORT_GUARD_PX = 1000;

interface ScrollPanelUnfillControllerOptions {
    findNodeForToken: (scrollToken: string) => HTMLElement | null;
    getExcessHeight: (backwards: boolean) => number;
    getItemList: () => HTMLOListElement | null;
    getScrollIdlePromise: () => Promise<void> | null;
    getScrollNode: () => HTMLDivElement | null;
    isUnmounted: () => boolean;
    onUnfillRequest: () => ((backwards: boolean, scrollToken: string) => void) | undefined;
}

function unfillMarkerForTiles(
    backwards: boolean,
    excessHeight: number,
    tiles: HTMLCollection,
): string | null {
    let markerScrollToken: string | null = null;

    for (let index = 0; index < tiles.length; index += 1) {
        const tile = tiles[backwards ? index : tiles.length - 1 - index] as HTMLElement;
        excessHeight -= tile.clientHeight;
        if (tile.clientHeight > excessHeight) break;
        markerScrollToken = firstScrollToken(tile) ?? markerScrollToken;
    }

    return markerScrollToken;
}

export class ScrollPanelUnfillController {
    private unfillDebouncer: number | null = null;
    private pendingUnfillRequestId = 0;

    public constructor(private readonly options: ScrollPanelUnfillControllerOptions) {}

    public dispose(): void {
        this.pendingUnfillRequestId += 1;
        if (this.unfillDebouncer !== null) {
            window.clearTimeout(this.unfillDebouncer);
            this.unfillDebouncer = null;
        }
    }

    public check(backwards: boolean): void {
        if (!this.options.onUnfillRequest()) return;

        const excessHeight = this.options.getExcessHeight(backwards);
        const itemlist = this.options.getItemList();
        if (excessHeight <= 0 || !itemlist) {
            this.cancel();
            return;
        }

        const markerScrollToken = unfillMarkerForTiles(backwards, excessHeight, itemlist.children);
        if (!markerScrollToken) {
            this.cancel();
            return;
        }
        if (!this.canSafelyUnfillMarker(backwards, markerScrollToken)) {
            this.cancel();
            return;
        }

        if (this.unfillDebouncer !== null) {
            window.clearTimeout(this.unfillDebouncer);
        }
        const requestId = ++this.pendingUnfillRequestId;
        this.unfillDebouncer = window.setTimeout(() => {
            this.unfillDebouncer = null;
            void this.flushWhenIdle(requestId, backwards, markerScrollToken);
        }, UNFILL_REQUEST_DEBOUNCE_MS);
    }

    private cancel(): void {
        this.pendingUnfillRequestId += 1;
        if (this.unfillDebouncer === null) return;
        window.clearTimeout(this.unfillDebouncer);
        this.unfillDebouncer = null;
    }

    private async flushWhenIdle(
        requestId: number,
        backwards: boolean,
        markerScrollToken: string,
    ): Promise<void> {
        await this.options.getScrollIdlePromise()?.catch(() => undefined);
        if (this.options.isUnmounted() || requestId !== this.pendingUnfillRequestId) return;
        if (!this.canSafelyUnfillMarker(backwards, markerScrollToken)) return;
        markTimelinePerformance("unfill-request");
        this.options.onUnfillRequest()?.(backwards, markerScrollToken);
    }

    private canSafelyUnfillMarker(backwards: boolean, scrollToken: string): boolean {
        const scrollNode = this.options.getScrollNode();
        const markerNode = this.options.findNodeForToken(scrollToken);
        if (!scrollNode || !markerNode) return false;

        const viewport = scrollNode.getBoundingClientRect();
        const marker = markerNode.getBoundingClientRect();
        const guard = Math.max(scrollNode.clientHeight, UNFILL_VIEWPORT_GUARD_PX);

        return isUnfillMarkerSafelyOutsideViewport({
            backwards,
            guardPx: guard,
            markerBottom: marker.bottom,
            markerTop: marker.top,
            viewportBottom: viewport.bottom,
            viewportTop: viewport.top,
        });
    }
}
