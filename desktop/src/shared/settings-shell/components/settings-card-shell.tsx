import type {
  ComponentPropsWithoutRef,
  ReactNode,
} from "react";
import { cn } from "@/lib/utils";

interface SettingsCardShellProps
  extends Omit<ComponentPropsWithoutRef<"section">, "title"> {
  description: ReactNode;
  icon: ReactNode;
  title: ReactNode;
}

export function SettingsCardShell({
  children,
  className,
  description,
  icon,
  title,
  ...props
}: SettingsCardShellProps) {
  return (
    <section
      {...props}
      className={cn(
        "min-w-0 space-y-4 rounded-xl border border-border bg-card p-4 outline-none transition-[border-color,box-shadow] data-[setting-focused=true]:border-ring data-[setting-focused=true]:ring-2 data-[setting-focused=true]:ring-ring/40 md:p-6",
        className,
      )}
    >
      <div className="flex items-start gap-3" data-settings-card-header>
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground">
          {icon}
        </div>
        <div className="min-w-0">
          <h4
            className="text-sm font-semibold text-foreground"
            data-settings-card-title
          >
            {title}
          </h4>
          <p
            className="mt-1 break-words text-sm text-muted-foreground"
            data-settings-card-description
          >
            {description}
          </p>
        </div>
      </div>
      {children}
    </section>
  );
}
