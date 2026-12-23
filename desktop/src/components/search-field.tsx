import * as React from "react";
import { Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { SimpleTooltip } from "@/components/ui/tooltip";

export interface SearchFieldProps
  extends Omit<
    React.ComponentProps<"input">,
    "aria-label" | "defaultValue" | "onChange" | "placeholder" | "type" | "value"
  > {
  value: string;
  onValueChange: (value: string) => void;
  label: string;
  placeholder?: string;
  clearLabel: string;
  clearButtonVariant?: React.ComponentProps<typeof Button>["variant"];
  isActive?: boolean;
  showClear?: boolean;
  onClear?: () => void;
  containerClassName?: string;
}

export const SearchField = React.forwardRef<HTMLInputElement, SearchFieldProps>(
  (
    {
      value,
      onValueChange,
      label,
      placeholder = label,
      clearLabel,
      clearButtonVariant = "ghost",
      isActive = false,
      showClear = Boolean(value),
      onClear,
      containerClassName,
      className,
      onKeyDown,
      ...inputProps
    },
    ref,
  ) => {
    const handleClear = () => {
      if (onClear) {
        onClear();
        return;
      }
      onValueChange("");
    };

    return (
      <div
        data-slot="search-field"
        className={cn("relative min-w-0", containerClassName)}
      >
        <Search
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2",
            isActive ? "text-foreground" : "text-muted-foreground",
          )}
        />
        <Input
          {...inputProps}
          ref={ref}
          type="text"
          role="searchbox"
          inputMode="search"
          value={value}
          aria-label={label}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onValueChange(event.target.value)}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            if (!event.defaultPrevented && event.key === "Escape" && showClear) {
              event.preventDefault();
              handleClear();
            }
          }}
          className={cn("h-8 pl-8 pr-8 text-xs", className)}
        />
        {showClear && (
          <SimpleTooltip content={clearLabel}>
            <Button
              type="button"
              variant={clearButtonVariant}
              size="icon-xs"
              aria-label={clearLabel}
              onClick={handleClear}
              className="absolute right-1 top-1/2 -translate-y-1/2 text-muted-foreground"
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
            </Button>
          </SimpleTooltip>
        )}
      </div>
    );
  },
);

SearchField.displayName = "SearchField";
