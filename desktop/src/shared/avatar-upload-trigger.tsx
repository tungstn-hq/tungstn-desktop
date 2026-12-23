import * as React from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface AvatarUploadTriggerProps
  extends Omit<React.ComponentProps<typeof Button>, "children" | "size" | "variant"> {
  children: React.ReactNode;
  overlay: React.ReactNode;
  overlayContentClassName?: string;
  shapeClassName?: string;
}

/**
 * Feature-agnostic avatar edit trigger.
 *
 * Upload, crop, and persistence logic stay with the caller. This component
 * only owns shared button behavior and an overlay visible to mouse and
 * keyboard users.
 */
export const AvatarUploadTrigger = React.forwardRef<
  HTMLButtonElement,
  AvatarUploadTriggerProps
>(function AvatarUploadTrigger(
  {
    children,
    className,
    overlay,
    overlayContentClassName,
    shapeClassName = "rounded-full",
    type = "button",
    ...props
  },
  ref,
) {
  return (
    <Button
      ref={ref}
      type={type}
      variant="ghost"
      size="inline"
      className={cn(
        "group relative block overflow-hidden",
        shapeClassName,
        className,
      )}
      {...props}
    >
      {children}
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 text-white transition-none group-hover:bg-black/45 group-focus-visible:bg-black/45",
          shapeClassName,
        )}
      >
        <span
          className={cn(
            "inline-flex items-center justify-center gap-1 rounded-md bg-black/70 px-2 py-1 text-xs font-medium opacity-0 shadow-sm transition-none group-hover:opacity-100 group-focus-visible:opacity-100",
            overlayContentClassName,
          )}
        >
          {overlay}
        </span>
      </span>
    </Button>
  );
});

AvatarUploadTrigger.displayName = "AvatarUploadTrigger";
