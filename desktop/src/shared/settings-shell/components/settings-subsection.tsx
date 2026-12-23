import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SettingsSubsectionProps
  extends Omit<ComponentPropsWithoutRef<"section">, "title"> {
  action?: ReactNode;
  description?: ReactNode;
  divided?: boolean;
  icon?: ReactNode;
  title?: ReactNode;
}

export function SettingsSubsection({
  action,
  children,
  className,
  description,
  divided = false,
  icon,
  title,
  ...props
}: SettingsSubsectionProps) {
  const hasHeader = title !== undefined || description !== undefined || icon !== undefined;

  return (
    <section
      {...props}
      className={cn(
        "min-w-0 space-y-4",
        divided && "border-t border-border/70 pt-6",
        className,
      )}
    >
      {hasHeader && (
        <div className="flex min-w-0 items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            {icon && (
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground">
                {icon}
              </div>
            )}
            <div className="min-w-0">
              {title !== undefined && (
                <h5 className="break-words text-sm font-semibold text-foreground">
                  {title}
                </h5>
              )}
              {description !== undefined && (
                <p className="mt-1 break-words text-xs text-muted-foreground">
                  {description}
                </p>
              )}
            </div>
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </div>
      )}
      {children}
    </section>
  );
}
