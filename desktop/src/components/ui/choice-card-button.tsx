import * as React from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface ChoiceCardButtonProps
  extends Omit<React.ComponentProps<typeof Button>, "variant"> {
  selected: boolean;
  contentAlignment?: "center" | "start";
}

/**
 * Selectable card surface for settings and picker choices.
 *
 * The component owns interaction and selection styling while callers retain
 * complete control over the card's slotted content.
 */
export const ChoiceCardButton = React.forwardRef<
  HTMLButtonElement,
  ChoiceCardButtonProps
>(function ChoiceCardButton(
  {
    className,
    contentAlignment = "center",
    selected,
    type = "button",
    ...props
  },
  ref,
) {
  return (
    <Button
      ref={ref}
      type={type}
      variant="outline"
      aria-pressed={selected}
      data-selected={selected ? "true" : "false"}
      className={cn(
        "h-auto w-full justify-start gap-3 whitespace-normal rounded-lg px-4 py-3 text-left shadow-none",
        contentAlignment === "start" ? "items-start" : "items-center",
        selected
          ? "border-primary bg-primary/10 text-foreground"
          : "border-border bg-background/40 text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
});

ChoiceCardButton.displayName = "ChoiceCardButton";
