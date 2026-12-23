import { createContext, type ReactNode, useContext } from "react";
import { TooltipContent } from "@/components/ui/tooltip";

export const CollapsedSidebarTooltipContext = createContext(false);

export function CollapsedSidebarTooltipContent({ children }: { children: ReactNode }) {
    const isSidebarCollapsed = useContext(CollapsedSidebarTooltipContext);

    if (!isSidebarCollapsed) return null;

    return (
        <TooltipContent side="right" align="center" sideOffset={10}>
            {children}
        </TooltipContent>
    );
}
