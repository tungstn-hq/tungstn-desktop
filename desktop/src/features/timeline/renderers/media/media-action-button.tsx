import { forwardRef } from "react";
import { Button, type ButtonProps } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type MediaActionButtonProps = Omit<
  ButtonProps,
  "asChild" | "size" | "variant"
>;

/**
 * Compact action used on timeline media surfaces.
 *
 * Uses the shared ghost variant for the same neutral hover treatment as timeline gutters.
 */
export const MediaActionButton = forwardRef<
  HTMLButtonElement,
  MediaActionButtonProps
>(({ className, type = "button", ...props }, ref) => (
  <Button
    ref={ref}
    type={type}
    variant="ghost"
    size="icon-md"
    className={cn(
      "shrink-0 text-muted-foreground disabled:cursor-wait",
      className,
    )}
    {...props}
  />
));
MediaActionButton.displayName = "MediaActionButton";
