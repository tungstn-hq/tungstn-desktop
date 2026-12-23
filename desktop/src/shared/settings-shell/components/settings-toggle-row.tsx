import { useId, type HTMLAttributes, type ReactNode } from "react";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

export interface SettingsToggleRowProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  id?: string;
  title: ReactNode;
  badge?: ReactNode;
  description?: ReactNode;
  controlPrefix?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  switchAriaLabel?: string;
  onCheckedChange: (checked: boolean) => void;
}

export function SettingsToggleRow({
  id,
  title,
  badge,
  description,
  controlPrefix,
  checked,
  disabled,
  switchAriaLabel,
  onCheckedChange,
  className,
  ...props
}: SettingsToggleRowProps) {
  const generatedId = useId();
  const switchId = id ?? generatedId;
  const descriptionId = description ? `${switchId}-description` : undefined;

  const switchControl = (
    <Switch
      id={switchId}
      aria-label={switchAriaLabel}
      aria-describedby={descriptionId}
      className="mt-0.5"
      checked={checked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
    />
  );

  return (
    <div
      {...props}
      className={cn(
        "flex min-w-0 flex-wrap items-start justify-between gap-3 rounded-lg py-3 outline-none transition-shadow data-[setting-focused=true]:ring-2 data-[setting-focused=true]:ring-ring/40",
        className,
      )}
    >
      <div className="min-w-0 flex-1 basis-56 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor={switchId}
            className={cn(
              "break-words text-sm font-medium text-foreground",
              disabled ? "cursor-not-allowed" : "cursor-pointer",
            )}
          >
            {title}
          </label>
          {badge}
        </div>
        {description ? (
          <div id={descriptionId} className="break-words text-xs text-muted-foreground">
            {description}
          </div>
        ) : null}
      </div>
      {controlPrefix ? (
        <div className="flex shrink-0 items-center gap-3">
          {controlPrefix}
          {switchControl}
        </div>
      ) : switchControl}
    </div>
  );
}
