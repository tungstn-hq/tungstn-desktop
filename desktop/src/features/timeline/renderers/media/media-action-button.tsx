import { forwardRef } from "react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type MediaActionButtonSize = "icon-sm" | "icon-md";

export type MediaActionButtonProps = Omit<
  ButtonProps,
  "asChild" | "size" | "variant"
> & {
  size?: MediaActionButtonSize;
};

/**
 * Compact action used on timeline media surfaces.
 *
 * Uses the shared ghost variant for the same neutral hover treatment as timeline gutters.
 */
export const MediaActionButton = forwardRef<
  HTMLButtonElement,
  MediaActionButtonProps
>(({ className, size = "icon-md", type = "button", ...props }, ref) => (
  <Button
    ref={ref}
    type={type}
    variant="ghost"
    size={size}
    className={cn(
      "shrink-0 text-muted-foreground disabled:cursor-wait",
      className,
    )}
    {...props}
  />
));
MediaActionButton.displayName = "MediaActionButton";
