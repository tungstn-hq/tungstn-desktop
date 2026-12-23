import type { ReactNode } from "react";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuSeparator,
    ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { ContextAction } from "./context-action-types";

export function ContextMenuSurface({
    actions,
    children,
    className = "w-44",
}: {
    actions: ContextAction[];
    children: ReactNode;
    className?: string;
}) {
    if (actions.length === 0) return <>{children}</>;

    return (
        <ContextMenu>
            <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
            <ContextMenuContent className={className}>
                {actions.map((action) => {
                    if (action.kind === "separator") {
                        return <ContextMenuSeparator key={action.id} />;
                    }

                    const Icon = action.icon;
                    return (
                        <ContextMenuItem
                            key={action.id}
                            disabled={action.disabled}
                            variant={action.variant}
                            onSelect={() => {
                                if (!action.disabled) action.onSelect();
                            }}
                            className="gap-2"
                        >
                            {Icon && <Icon className="h-4 w-4" />}
                            {action.label}
                        </ContextMenuItem>
                    );
                })}
            </ContextMenuContent>
        </ContextMenu>
    );
}
