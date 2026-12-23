/**
 * ScrollArea atom — custom scrollbar styling.
 */

import { forwardRef, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/utils";

interface ScrollAreaProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

export const ScrollArea = forwardRef<HTMLDivElement, ScrollAreaProps>(
  function ScrollArea({ children, className, ...props }, ref) {
    return (
      <div
        ref={ref}
        className={cn(
          "overflow-y-auto scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted",
          className,
        )}
        {...props}
      >
        {children}
      </div>
    );
  },
);
