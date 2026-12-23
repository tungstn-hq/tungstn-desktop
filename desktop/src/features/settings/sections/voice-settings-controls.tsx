import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { SettingsControlRow } from "@/shared/settings-shell";
import {
  settingTargetId,
  type SettingDefinition,
} from "@/features/settings/model/settings-registry";
import type { SelectOption } from "./voice-settings-model";

export function LabeledSelect({
  id,
  label,
  description,
  value,
  disabled,
  options,
  onChange,
  setting,
}: {
  id: string;
  label: string;
  description: ReactNode;
  value: string;
  disabled?: boolean;
  options: ReadonlyArray<SelectOption>;
  onChange: (value: string) => void;
  setting?: SettingDefinition;
}) {
  return (
    <SettingsControlRow
      title={label}
      description={description}
      htmlFor={id}
      data-setting-id={setting ? settingTargetId(setting) : undefined}
      tabIndex={setting ? -1 : undefined}
    >
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger id={id} aria-describedby={`${id}-description`} className="w-full min-w-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="item-aligned">
          {options.map((option) => (
            <SelectItem
              key={option.value}
              value={option.value}
              disabled={option.disabled}
            >
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsControlRow>
  );
}

export function PresetSlider<T extends string | number>({
  label,
  description,
  value,
  disabled,
  options,
  onChange,
}: {
  label: string;
  description: string;
  value: T;
  disabled?: boolean;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  const currentIndex = options.findIndex((option) => option.value === value);
  const displayLabel = options[currentIndex]?.label ?? String(value);

  return (
    <div className="space-y-3 py-3">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-sm font-medium text-foreground">{label}</p>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        <div className="min-w-24 shrink-0 rounded-md border border-border bg-background px-2.5 py-1 text-right text-sm text-foreground">
          {displayLabel}
        </div>
      </div>

      <Slider
        size="lg"
        min={0}
        max={options.length - 1}
        step={1}
        value={[currentIndex < 0 ? 0 : currentIndex]}
        disabled={disabled}
        onValueChange={([index]) => {
          const next = options[index ?? 0];
          if (next) onChange(next.value);
        }}
      />

      <div className="flex flex-wrap justify-between gap-2 text-xs uppercase tracking-[0.18em] text-muted-foreground">
        {options.map((option) => (
          <span key={String(option.value)}>{option.label}</span>
        ))}
      </div>
    </div>
  );
}

export function SliderControl({
  label,
  description,
  unit,
  value,
  min,
  max,
  step,
  disabled,
  formatValue,
  onChange,
}: {
  label: string;
  description: string;
  unit?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  formatValue?: (value: number) => string;
  onChange: (value: string) => void;
}) {
  const display = formatValue ? formatValue(value) : unit ? `${value} ${unit}` : `${value}`;

  return (
    <div className="space-y-3 py-3">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-sm font-medium text-foreground">{label}</p>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        <div className="min-w-24 shrink-0 rounded-md border border-border bg-background px-2.5 py-1 text-right text-sm text-foreground">
          {display}
        </div>
      </div>
      <Slider
        size="lg"
        min={min}
        max={max}
        step={step}
        value={[value]}
        disabled={disabled}
        onValueChange={([nextValue]) => {
          onChange(String(nextValue ?? min));
        }}
      />
    </div>
  );
}
import type { ReactNode } from "react";
