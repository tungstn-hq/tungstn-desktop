import type { ReactNode } from "react";
import {
    ContextMenu,
    ContextMenuContent,
    ContextMenuItem,
    ContextMenuLabel,
    ContextMenuRadioGroup,
    ContextMenuRadioItem,
    ContextMenuSeparator,
    ContextMenuSub,
    ContextMenuSubContent,
    ContextMenuSubTrigger,
    ContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { ContextAction } from "./context-action-types";

function renderContextActions(actions: ContextAction[]): ReactNode {
    return actions.map((action) => {
        if (action.kind === "separator") {
            return <ContextMenuSeparator key={action.id} />;
        }

        if (action.kind === "label") {
            return (
                <ContextMenuLabel key={action.id}>
                    {action.label}
                </ContextMenuLabel>
            );
        }

        if (action.kind === "radio-group") {
            return (
                <ContextMenuRadioGroup key={action.id} value={action.value}>
                    {action.options.map((option) => {
                        const OptionIcon = option.icon;
                        return (
                            <ContextMenuRadioItem
                                key={option.value}
                                value={option.value}
                                disabled={option.disabled}
                                onSelect={() => {
                                    if (!option.disabled) {
                                        action.onValueChange(option.value);
                                    }
                                }}
                                className="gap-2"
                            >
                                {OptionIcon && <OptionIcon className="h-4 w-4" />}
                                {option.label}
                            </ContextMenuRadioItem>
                        );
                    })}
                </ContextMenuRadioGroup>
            );
        }

        if (action.kind === "submenu") {
            const SubIcon = action.icon;
            return (
                <ContextMenuSub key={action.id}>
                    <ContextMenuSubTrigger disabled={action.disabled} className="gap-2">
                        {SubIcon && <SubIcon className="h-4 w-4" />}
                        <span className="min-w-0 flex-1 truncate">{action.label}</span>
                        {action.badge && (
                            <span className="shrink-0 text-xs text-muted-foreground">
                                {action.badge}
                            </span>
                        )}
                    </ContextMenuSubTrigger>
                    <ContextMenuSubContent className={action.contentClassName ?? "min-w-44"}>
                        {renderContextActions(action.items)}
                    </ContextMenuSubContent>
                </ContextMenuSub>
            );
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
    });
}

export function ContextMenuSurface({
    actions,
    children,
    className = "min-w-44",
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
                {renderContextActions(actions)}
            </ContextMenuContent>
        </ContextMenu>
    );
}
