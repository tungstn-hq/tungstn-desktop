import type { ComponentProps } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export function ContentFrame({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="content-frame"
      className={cn("min-w-0 max-w-full overflow-hidden rounded-lg border border-border/60 bg-muted text-foreground not-italic", className)}
      {...props}
    />
  );
}

export function ContentGutter({
  className,
  separator = false,
  ...props
}: ComponentProps<"div"> & { separator?: boolean }) {
  return (
    <div
      data-slot="content-gutter"
      className={cn(
        "flex min-h-11 min-w-0 flex-wrap items-center gap-2 bg-background/20 px-3 py-2 text-xs text-muted-foreground",
        separator && "border-t border-border/60",
        className,
      )}
      {...props}
    />
  );
}

export function ContentGutterText({ className, ...props }: ComponentProps<"span">) {
  return <span className={cn("leading-4", className)} {...props} />;
}

export function ContentGutterBadge({
  children,
  className,
  ...props
}: Omit<ComponentProps<typeof Badge>, "variant">) {
  return (
    <Badge
      variant="secondary"
      className={cn("h-7 min-w-0 max-w-full shrink-0 px-2 py-0 text-xs font-medium hover:bg-secondary", className)}
      {...props}
    >
      <ContentGutterText className="truncate">{children}</ContentGutterText>
    </Badge>
  );
}

export function ContentGutterActions({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("ml-auto flex shrink-0 items-center gap-1", className)} {...props} />;
}
