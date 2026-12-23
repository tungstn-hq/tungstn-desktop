import type { ElementType, HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

interface SettingsFieldRowProps
  extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  as?: "div" | "label";
}

export function SettingsFieldRow({
  as = "div",
  className,
  ...props
}: SettingsFieldRowProps) {
  const Component: ElementType = as;

  return (
    <Component
      {...props}
      className={cn(
        "rounded-lg border border-border/70 bg-background/40 px-4 py-3",
        className,
      )}
    />
  );
}
