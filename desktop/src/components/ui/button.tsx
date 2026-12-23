/**
 * Semantic action primitive.
 *
 * Hover feedback is immediate by default. Keep any deliberate layout/state
 * animation scoped to its properties rather than animating all changes.
 * Variants own color, hover, focus, and disabled policy. Sizes own standard
 * control dimensions. Call sites may add placement and deliberately local
 * surface styling, but must not reconstruct a semantic variant or focus policy.
 * Feature-specific shapes belong in a shared or feature-local composite that
 * composes this primitive.
 */

import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";
import { sidebarItemHoverClassName } from "./sidebar-item-styles";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 cursor-pointer [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-[oklch(from_var(--color-primary)_calc(l*0.85)_c_h)] text-primary-foreground shadow hover:bg-[oklch(from_var(--color-primary)_calc(l*0.78)_c_h)]",
        destructive: "bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90",
        "destructive-secondary": "bg-secondary text-destructive shadow-sm hover:bg-secondary/80",
        "destructive-ghost": "text-destructive hover:bg-destructive/10 hover:text-destructive focus-visible:ring-destructive/30 dark:hover:bg-destructive/20",
        "destructive-outline": "border border-destructive/40 bg-transparent text-destructive shadow-sm hover:bg-destructive/10",
        outline: "border border-border bg-transparent shadow-sm hover:bg-accent hover:text-accent-foreground",
        secondary: "bg-secondary text-secondary-foreground shadow-sm hover:bg-secondary/80",
        ghost: "hover:bg-accent hover:text-accent-foreground",
        sidebar: sidebarItemHoverClassName,
        // Rail hover shape and color feedback follow the immediate action default.
        rail: "data-[active=true]:bg-[oklch(from_var(--color-primary)_calc(l*0.85)_c_h)] data-[active=true]:text-primary-foreground data-[active=true]:shadow",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-9 px-4 py-2",
        xs: "h-6 gap-1 rounded-[calc(var(--radius)-7px)] px-2 text-xs",
        sm: "h-8 rounded-sm px-3 text-xs",
        lg: "h-10 rounded-md px-8",
        inline: "h-auto rounded-sm p-0",
        "icon-xs": "h-6 w-6 rounded-[calc(var(--radius)-7px)]",
        "icon-sm": "h-7 w-7 rounded-[calc(var(--radius)-6px)]",
        "icon-md": "h-8 w-8 rounded-sm",
        icon: "h-9 w-9",
        "icon-lg": "h-12 w-12",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot.Root : "button"
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
