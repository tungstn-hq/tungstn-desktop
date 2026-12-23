import type { ComponentPropsWithRef, ReactNode } from "react";
import { cn } from "@/lib/utils";

export function SettingsPanelHeading({ id, title, description }: {
  id?: string;
  title: string;
  description?: string;
}) {
  return (
    <>
      <h3 id={id} className="break-words text-lg font-semibold text-foreground" data-settings-subheading>
        {title}
      </h3>
      {description && <p className="break-words text-sm text-muted-foreground">{description}</p>}
    </>
  );
}

export interface SettingsPanelProps extends ComponentPropsWithRef<"section"> {
  heading: ReactNode;
  action?: ReactNode;
  bodyClassName?: string;
  children: ReactNode;
}

export function SettingsPanel({
  heading,
  action,
  className,
  bodyClassName,
  children,
  ...props
}: SettingsPanelProps) {
  return (
    <section {...props} className={cn("min-w-0 space-y-3", className)}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-border/70 pb-3">
        <div className="min-w-0 flex-1 basis-48">{heading}</div>
        {action && <div className="min-w-0 max-w-full">{action}</div>}
      </div>
      <div className={cn("min-w-0 space-y-4", bodyClassName)}>{children}</div>
    </section>
  );
}
