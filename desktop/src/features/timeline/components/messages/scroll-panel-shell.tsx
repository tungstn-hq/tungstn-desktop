/*
Copyright 2024 New Vector Ltd.
Copyright 2015-2022 The Matrix.org Foundation C.I.C.

SPDX-License-Identifier: AGPL-3.0-only OR GPL-3.0-only OR LicenseRef-Element-Commercial
Tungstn uses the GPL-3.0-only option. See LICENSE and LICENSING.md at the
repository root for the selected license text and attribution.

Extracted from Tungstn's local port of Element Web's ScrollPanel render shell
(scroll-panel.tsx, ported 2026-05-30, extracted 2026-06-28).
*/

import type { CSSProperties, ReactNode, RefObject, UIEvent } from "react";
import { cn } from "@/lib/utils";

interface ScrollPanelShellProps {
    children?: ReactNode;
    className?: string;
    collectScroll: (divScroll: HTMLDivElement | null) => void;
    fixedChildren?: ReactNode;
    itemListRef: RefObject<HTMLOListElement | null>;
    listClassName?: string;
    onScroll: (event: UIEvent<HTMLDivElement>) => void;
    style?: CSSProperties;
}

export function ScrollPanelShell({
    children,
    className,
    collectScroll,
    fixedChildren,
    itemListRef,
    listClassName,
    onScroll,
    style,
}: ScrollPanelShellProps): ReactNode {
    return (
        <div
            ref={collectScroll}
            className={cn("mx_ScrollPanel", className)}
            data-scroll-instant
            onScroll={onScroll}
            style={style}
        >
            {fixedChildren}
            <div className="mx_RoomView_messageListWrapper relative flex flex-col justify-end">
                <ol
                    ref={itemListRef}
                    className={cn(
                        "mx_RoomView_MessageList relative flex flex-col justify-end box-border",
                        listClassName,
                    )}
                    aria-live="polite"
                    role="list"
                >
                    {children}
                </ol>
            </div>
        </div>
    );
}
