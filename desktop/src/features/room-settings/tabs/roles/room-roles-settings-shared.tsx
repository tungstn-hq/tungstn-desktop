import type { ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { RoomPowerLevelUser } from "@/core/types";
import { powerLevelRoleLabel } from "../../model/room-power-levels";

export function ErrorNotice({ message }: { message: string }) {
  return (
    <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {message}
    </div>
  );
}

export function PowerLevelBadge({ value }: { value: number }) {
  return (
    <span className="rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-foreground">
      {powerLevelRoleLabel(value)}
    </span>
  );
}

export function PowerLevelNumberInput(
  props: Omit<ComponentProps<typeof Input>, "inputMode" | "type">,
) {
  return <Input type="number" inputMode="numeric" step={1} {...props} />;
}

const presetPowerLevels = [
  { label: "Member", value: "0" },
  { label: "Moderator", value: "50" },
  { label: "Administrator", value: "100" },
] as const;

export function PowerLevelSelector({
  disabled,
  onChange,
  selectAriaLabel,
  selectDescribedBy,
  selectId,
  value,
  ...inputProps
}: Omit<ComponentProps<typeof Input>, "inputMode" | "onChange" | "type" | "value"> & {
  onChange: (value: string) => void;
  selectAriaLabel?: string;
  selectDescribedBy?: string;
  selectId?: string;
  value: string;
}) {
  const presetValue = presetPowerLevels.some((preset) => preset.value === value)
    ? value
    : "custom";
  const resolvedSelectAriaLabel = selectAriaLabel ?? (!selectId ? inputProps["aria-label"] : undefined);

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_5.5rem] gap-2">
      <Select
        value={presetValue}
        disabled={disabled}
        onValueChange={(nextValue) => {
          if (nextValue !== "custom") onChange(nextValue);
        }}
      >
        <SelectTrigger
          id={selectId}
          aria-label={resolvedSelectAriaLabel}
          aria-describedby={selectDescribedBy}
          className="w-full min-w-0"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {presetPowerLevels.map((preset) => (
            <SelectItem key={preset.value} value={preset.value}>
              {preset.label}
            </SelectItem>
          ))}
          <SelectItem value="custom">Custom</SelectItem>
        </SelectContent>
      </Select>
      <PowerLevelNumberInput
        {...inputProps}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

export function initialsForUser(user: RoomPowerLevelUser): string {
  const label = user.display_name ?? user.user_id;
  const trimmed = label.trim();
  if (!trimmed) return "?";
  return trimmed.slice(0, 2).toUpperCase();
}
