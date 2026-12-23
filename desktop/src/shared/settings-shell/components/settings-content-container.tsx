import type { ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";

type SettingsContentContainerProps = ComponentPropsWithoutRef<"div">;

export function SettingsContentContainer({
  className,
  ...props
}: SettingsContentContainerProps) {
  return (
    <div
      {...props}
      className={cn(
        "mx-auto w-full max-w-6xl min-w-0 px-6 lg:px-8",
        className,
      )}
    />
  );
}
