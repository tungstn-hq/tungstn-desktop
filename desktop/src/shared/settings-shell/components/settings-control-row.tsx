import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SettingsControlRowProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  title: ReactNode;
  description?: ReactNode;
  htmlFor: string;
  children: ReactNode;
}

export function SettingsControlRow({
  title, description, htmlFor, children, className, ...props
}: SettingsControlRowProps) {
  return (
    <div {...props} className={cn("@container/setting-control py-3", className)} data-settings-control-row>
      <div className="grid gap-3 @xl/setting-control:grid-cols-[minmax(0,1fr)_20rem] @xl/setting-control:items-center">
        <div className="min-w-0 space-y-1">
          <label htmlFor={htmlFor} className="block text-sm font-medium text-foreground">{title}</label>
          {description && <div id={`${htmlFor}-description`} className="text-xs text-muted-foreground">{description}</div>}
        </div>
        <div className="min-w-0">
          {children}
        </div>
      </div>
    </div>
  );
}
