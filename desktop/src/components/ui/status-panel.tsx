import type { ReactNode } from "react";
import { CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const statusPanelVariants = cva("", {
  variants: {
    layout: {
      panel:
        "grid grid-cols-[minmax(0,1fr)] gap-3 rounded-sm border shadow-none sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center",
      banner:
        "flex min-h-9 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-none border-x-0 border-t-0 border-b",
    },
    size: {
      default: "text-sm leading-5",
      compact: "text-xs leading-5",
    },
    variant: {
      info: "border-border/80 bg-muted/45 text-foreground",
      warning:
        "border-[oklch(from_var(--color-warning)_calc(l*0.72)_c_h/0.35)] bg-warning/10 text-foreground dark:border-warning/30 dark:bg-warning/[0.09]",
      error:
        "border-destructive/30 bg-destructive/[0.08] text-foreground dark:border-destructive/35 dark:bg-destructive/12",
      success:
        "border-success/30 bg-success/[0.08] text-foreground dark:border-success/30 dark:bg-success/10",
    },
  },
  compoundVariants: [
    { layout: "panel", size: "default", className: "px-3.5 py-2.5" },
    { layout: "panel", size: "compact", className: "px-3 py-2" },
    { layout: "banner", size: "default", className: "px-3 py-1.5" },
    { layout: "banner", size: "compact", className: "px-3 py-1.5" },
  ],
  defaultVariants: {
    layout: "panel",
    size: "default",
    variant: "info",
  },
});

const iconClasses: Record<NonNullable<StatusPanelProps["variant"]>, string> = {
  info: "text-primary",
  warning: "text-[oklch(from_var(--color-warning)_calc(l*0.68)_c_h)] dark:text-warning",
  error: "text-destructive dark:text-[oklch(from_var(--color-destructive)_calc(l+0.12)_c_h)]",
  success: "text-success",
};

const variantIcons = {
  info: Info,
  warning: TriangleAlert,
  error: CircleAlert,
  success: CircleCheck,
};

export interface StatusPanelProps
  extends
    React.ComponentProps<"div">,
    VariantProps<typeof statusPanelVariants> {
  action?: ReactNode;
}

export function StatusPanel({
  variant = "info",
  layout = "panel",
  size = "default",
  action,
  className,
  children,
  ...props
}: StatusPanelProps) {
  const resolvedVariant = variant ?? "info";
  const resolvedLayout = layout ?? "panel";
  const resolvedSize = size ?? "default";
  const Icon = variantIcons[resolvedVariant];

  return (
    <div
      data-slot="status-panel"
      role={resolvedVariant === "error" ? "alert" : "status"}
      className={cn(
        statusPanelVariants({
          variant: resolvedVariant,
          layout: resolvedLayout,
          size: resolvedSize,
        }),
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "flex min-w-0 items-baseline gap-2.5",
          resolvedLayout === "banner" && "flex-[1_1_8rem]",
        )}
      >
        <span
          className="inline-flex h-[1cap] shrink-0 items-center before:h-[1cap] before:content-['']"
          aria-hidden="true"
        >
          <Icon className={cn("size-4 shrink-0", iconClasses[resolvedVariant])} />
        </span>
        <div className="min-w-0 wrap-anywhere">{children}</div>
      </div>
      {action && (
        <div
          className={
            resolvedLayout === "banner"
              ? "ml-auto flex max-w-full flex-wrap items-center justify-end gap-1"
              : "flex max-w-full flex-wrap items-center gap-1.5 justify-self-start sm:justify-end sm:justify-self-end"
          }
        >
          {action}
        </div>
      )}
    </div>
  );
}
