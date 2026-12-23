import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const itemVariants = cva(
  "group/item relative flex w-full min-w-0 items-center gap-3 rounded-md border border-transparent text-left text-sm transition-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-[clickable=true]:cursor-pointer data-[clickable=true]:hover:bg-accent data-[clickable=true]:hover:text-accent-foreground has-data-[slot=item-actions]:grid has-data-[slot=item-actions]:grid-cols-[1fr_auto]",
  {
    variants: {
      variant: {
        default: "bg-transparent",
        muted: "bg-muted/50",
        outline: "border-border bg-background",
      },
      size: {
        default: "p-3",
        sm: "p-2",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

interface ItemProps
  extends React.ComponentProps<"div">,
    VariantProps<typeof itemVariants> {
  asChild?: boolean;
  clickable?: boolean;
}

function Item({
  className,
  variant,
  size,
  asChild = false,
  clickable,
  ...props
}: ItemProps) {
  const Comp = asChild ? Slot.Root : "div";

  return (
    <Comp
      data-slot="item"
      data-clickable={clickable ? "true" : undefined}
      className={cn(itemVariants({ variant, size, className }))}
      {...props}
    />
  );
}

function ItemMedia({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-media"
      className={cn("flex shrink-0 items-center justify-center", className)}
      {...props}
    />
  );
}

function ItemContent({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-content"
      className={cn("min-w-0 flex-1 space-y-1", className)}
      {...props}
    />
  );
}

function ItemTitle({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-title"
      className={cn("min-w-0 text-sm font-medium leading-none text-foreground", className)}
      {...props}
    />
  );
}

function ItemDescription({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-description"
      className={cn("min-w-0 text-sm leading-relaxed text-muted-foreground", className)}
      {...props}
    />
  );
}

function ItemActions({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="item-actions"
      className={cn("flex shrink-0 items-center gap-2 self-start", className)}
      {...props}
    />
  );
}

export {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  itemVariants,
};
