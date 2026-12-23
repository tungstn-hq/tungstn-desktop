/*
Copyright 2024 New Vector Ltd.
Copyright 2015-2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Tungstn uses the GPL-3.0-only option. See LICENSE and LICENSING.md at the
repository root for the selected license text and attribution.

Derived from Element Web's ScrollPanel prevent-shrinking logic ported in
scroll-panel.tsx (2026-05-30), extracted and adapted into this module on
2026-06-28.
*/

import type { TimelineScrollState } from "./scroll-panel-scroll-state";

interface PreventShrinkingState {
    offsetFromBottom: number;
    offsetNode: HTMLElement;
}

export class ScrollPanelPreventShrinkingController {
    private state: PreventShrinkingState | null = null;

    public hasState(): boolean {
        return this.state !== null;
    }

    public preventShrinking(messageList: HTMLOListElement | null): void {
        const tiles = messageList?.children;
        if (!tiles || !messageList) return;

        let lastTileNode: HTMLElement | undefined;
        for (let index = tiles.length - 1; index >= 0; index -= 1) {
            const node = tiles[index] as HTMLElement;
            if (node.dataset.scrollTokens) {
                lastTileNode = node;
                break;
            }
        }
        if (!lastTileNode) return;

        this.clearPreventShrinking(messageList);
        const offsetFromBottom = messageList.clientHeight - (lastTileNode.offsetTop + lastTileNode.clientHeight);
        this.state = {
            offsetFromBottom,
            offsetNode: lastTileNode,
        };
    }

    public clearPreventShrinking(messageList: HTMLOListElement | null): void {
        const balanceElement = messageList?.parentElement;
        if (balanceElement) balanceElement.style.removeProperty("paddingBottom");
        this.state = null;
    }

    public updatePreventShrinking({
        messageList,
        scrollNode,
        scrollState,
    }: {
        messageList: HTMLOListElement | null;
        scrollNode: HTMLDivElement | null;
        scrollState: TimelineScrollState;
    }): void {
        if (!this.state || !messageList || !scrollNode) return;

        const { offsetNode, offsetFromBottom } = this.state;
        const balanceElement = messageList.parentElement;
        let shouldClear = !offsetNode.parentElement;

        if (!shouldClear && !scrollState.stuckAtBottom) {
            const spaceBelowViewport = scrollNode.scrollHeight - (scrollNode.scrollTop + scrollNode.clientHeight);
            shouldClear = spaceBelowViewport >= 200;
        }

        if (!shouldClear) {
            const currentOffset = messageList.clientHeight - (offsetNode.offsetTop + offsetNode.clientHeight);
            const offsetDiff = offsetFromBottom - currentOffset;
            if (offsetDiff > 0 && balanceElement) {
                balanceElement.style.paddingBottom = `${offsetDiff}px`;
            } else if (offsetDiff < 0) {
                shouldClear = true;
            }
        }

        if (shouldClear) {
            this.clearPreventShrinking(messageList);
        }
    }
}
