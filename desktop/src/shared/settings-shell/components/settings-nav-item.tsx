import * as React from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface SettingsNavItemProps
  extends Omit<React.ComponentProps<typeof Button>, "size" | "variant"> {
  kind?: "category" | "item";
  selected?: boolean;
}

export const SettingsNavItem = React.forwardRef<
  HTMLButtonElement,
  SettingsNavItemProps
>(function SettingsNavItem(
  {
    className,
    kind = "item",
    selected = false,
    type = "button",
    ...props
  },
  ref,
) {
  return (
    <Button
      ref={ref}
      type={type}
      variant={selected && kind === "item" ? "secondary" : "ghost"}
      aria-current={selected ? "page" : undefined}
      data-selected={selected ? "true" : "false"}
      className={cn(
        "h-auto w-full justify-start",
        kind === "category"
          ? "rounded-md px-2 py-1 text-xs font-semibold uppercase tracking-[0.18em]"
          : "gap-3 rounded-lg px-3 py-2 text-sm",
        !(selected && kind === "item") && "text-muted-foreground",
        selected && kind === "category" && "text-foreground",
        className,
      )}
      {...props}
    />
  );
});

SettingsNavItem.displayName = "SettingsNavItem";
