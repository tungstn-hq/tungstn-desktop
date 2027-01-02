/*
Copyright 2024 New Vector Ltd.
Copyright 2015-2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Tungstn uses the GPL-3.0-only option. See LICENSE and LICENSING.md at the
repository root for the selected license text and attribution.

Includes handle/prop contracts ported from Element Web's ScrollPanel in
scroll-panel.tsx (2026-05-30) and extracted into this module on 2026-06-28.
*/

import type { CSSProperties, ReactNode, UIEvent } from "react";
import type { TimelineScrollState } from "./scroll-panel-scroll-state";

export type ScrollPanelFillTrigger = "initial" | "scroll" | "update" | "manual";

export interface ScrollPanelFillRequestContext {
    backwards: boolean;
    depth: number;
    trigger: ScrollPanelFillTrigger;
}

export interface ScrollPanelHandle {
    checkFillState: () => void;
    clearPreventShrinking: () => void;
    getScrollNode: () => HTMLDivElement | null;
    getScrollState: () => TimelineScrollState;
    isAtBottom: () => boolean;
    preventShrinking: () => void;
    reconcileHeightAndAnchorSync: (reason?: string) => void;
    requestFill: (backwards: boolean) => Promise<void>;
    resetScrollState: () => void;
    scrollToBottom: () => void;
    scrollToToken: (token: string, options?: ScrollToTokenOptions) => boolean;
    scrollToTokenIfNeeded: (token: string) => boolean;
}

export interface ScrollToTokenOptions {
    offsetBase?: number;
    pixelOffset?: number;
    smooth?: boolean;
}

export interface ScrollPanelProps {
    children?: ReactNode;
    className?: string;
    fillEnabled?: boolean;
    threadRootId?: string;
    presentationGeneration?: number;
    fixedChildren?: ReactNode;
    listClassName?: string;
    onFillRequest?: (
        backwards: boolean,
        context?: ScrollPanelFillRequestContext,
    ) => Promise<boolean> | boolean;
    onFillStateSettled?: () => void;
    onViewportReady?: () => void;
    onScroll?: (event: UIEvent<HTMLDivElement>) => void;
    onUnfillRequest?: (backwards: boolean, scrollToken: string) => void;
    startAtBottom?: boolean;
    stickyBottom?: boolean;
    style?: CSSProperties;
}
