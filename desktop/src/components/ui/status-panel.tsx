import type { ReactNode } from "react";
import { CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const statusPanelVariants = cva(
  "border-l-3 px-3 text-sm",
  {
    variants: {
      layout: {
        panel: "grid grid-cols-[minmax(0,1fr)] gap-3 py-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center",
        banner: "flex min-h-9 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 py-1.5",
      },
      variant: {
        success: "border-l-success bg-success/10 text-muted-foreground",
        info: "border-l-primary bg-primary/10 text-muted-foreground",
        warning: "border-l-warning bg-warning/10 text-muted-foreground",
        error: "border-l-destructive bg-destructive/10 text-muted-foreground",
      },
    },
    defaultVariants: {
      layout: "panel",
      variant: "info",
    },
  },
);

const iconClasses: Record<NonNullable<StatusPanelProps["variant"]>, string> = {
  success: "text-success",
  info: "text-primary",
  warning: "text-warning",
  error: "text-destructive",
};

const variantIcons = {
  success: CircleCheck,
  info: Info,
  warning: TriangleAlert,
  error: CircleAlert,
};

interface StatusPanelProps
  extends
    React.ComponentProps<"div">,
    VariantProps<typeof statusPanelVariants> {
  action?: ReactNode;
}

export function StatusPanel({
  variant = "info",
  layout = "panel",
  action,
  className,
  children,
  ...props
}: StatusPanelProps) {
  const resolvedVariant = variant ?? "info";
  const Icon = variantIcons[resolvedVariant];

  return (
    <div
      role={resolvedVariant === "error" ? "alert" : "status"}
      className={cn(
        statusPanelVariants({ variant: resolvedVariant, layout }),
        className,
      )}
      {...props}
    >
      <div className={cn("flex min-w-0 items-center gap-2", layout === "banner" && "flex-[1_1_8rem]")}>
        <Icon
          className={cn("h-4 w-4 shrink-0", iconClasses[resolvedVariant])}
        />
        <div className="min-w-0 wrap-anywhere">{children}</div>
      </div>
      {action && (
        <div className={layout === "banner"
          ? "ml-auto flex max-w-full flex-wrap items-center justify-end gap-1"
          : "justify-self-start sm:justify-self-end"}>{action}</div>
      )}
    </div>
  );
}
