import * as React from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

function TooltipProvider({
  delayDuration = 0,
  disableHoverableContent = true,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      disableHoverableContent={disableHoverableContent}
      {...props}
    />
  )
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

function TooltipContent({
  className,
  sideOffset = 6,
  collisionPadding = 8,
  children,
  pointer = true,
  pointerClassName,
  motion = "side",
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & {
  pointer?: boolean;
  pointerClassName?: string;
  motion?: "side" | "rail";
}) {
  const defaultMotion =
    "data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=delayed-open]:zoom-in-95 data-[state=instant-open]:zoom-in-95";
  const motionClasses = motion === "rail" ? "slide-in-from-right-2" : defaultMotion;

  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          "z-50 flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-md bg-secondary px-3 py-1.5 text-xs text-secondary-foreground drop-shadow-md data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=instant-open]:animate-in data-[state=instant-open]:fade-in-0",
          // Unmount on close so Radix's open event cannot dismiss a tooltip mid-reentry.
          "data-[state=closed]:animate-none",
          // The animated Radix arrow wrapper can overlap the trigger's edge.
          "[&>span:has(>[data-slot=tooltip-arrow])]:pointer-events-none",
          motionClasses,
          className
        )}
        {...props}
      >
        {children}
        {pointer && (
          <TooltipPrimitive.Arrow
            data-slot="tooltip-arrow"
            width={12}
            height={6}
            className={cn(
              "overflow-visible fill-secondary stroke-secondary [stroke-width:1px]",
              pointerClassName
            )}
          />
        )}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

type SimpleTooltipProps = Omit<
  React.ComponentProps<typeof TooltipTrigger>,
  "asChild" | "children" | "content"
> & Pick<React.ComponentProps<typeof Tooltip>, "open" | "onOpenChange"> & {
  children: React.ReactElement;
  content: string;
  side?: React.ComponentProps<typeof TooltipContent>["side"];
  delayDuration?: number;
};

/** A UI hint with no layout wrapper; trigger props and refs pass through for asChild composition. */
function SimpleTooltip({
  children,
  content,
  side,
  delayDuration,
  open,
  onOpenChange,
  ...triggerProps
}: SimpleTooltipProps) {
  return (
    <TooltipProvider delayDuration={delayDuration}>
      <Tooltip open={open} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild {...triggerProps}>{children}</TooltipTrigger>
        <TooltipContent side={side}>{content}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export { SimpleTooltip, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger }
