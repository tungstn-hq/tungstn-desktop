import type { ReactNode } from "react";
import { ContextMenuSurface } from "@/components/context-actions/context-menu-surface";
import type { SpaceSummary } from "@/core/types";
import { useSpaceContextActions } from "./space-context-actions";

export function SpaceContextMenu({
    children,
    space,
}: {
    children: ReactNode;
    space: SpaceSummary;
}) {
    const actions = useSpaceContextActions(space);
    return (
        <ContextMenuSurface actions={actions}>
            {children}
        </ContextMenuSurface>
    );
}
