import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { UsernamePaint, UsernameStyle } from "@/generated/bindings";
import { matchesNameColorPreset, nameColorPresetIds, nameColorPresets, nameStylePresets, paintFromNamePreset } from "../model/name-style-presets";
import { NamePresetOption, useNamePresetLabels } from "./name-style-preset-options";

const optionClassName = "py-2 [&>span:last-child]:min-w-0 [&>span:last-child]:flex-1";
const triggerClassName = "w-full text-left sm:w-72 [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:flex-1";

export function NameStylePresetPicker({ name, draft, disabled, onChange }: { name: string; draft: UsernameStyle; disabled: boolean; onChange: (style: UsernameStyle) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const labels = useNamePresetLabels();
  const selected = nameStylePresets.find((preset) => preset.font === draft.font && matchesNameColorPreset(draft.paint, nameColorPresets[preset.palette]));
  return <div className="space-y-3">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
      <Label htmlFor={id}>{t("settings.account.nameStyle.presets.style", { defaultValue: "Style preset" })}</Label>
      <Select value={selected?.id ?? "custom"} disabled={disabled} onValueChange={(value) => {
        const preset = nameStylePresets.find((item) => item.id === value);
        if (preset) onChange({ ...draft, font: preset.font, paint: paintFromNamePreset(nameColorPresets[preset.palette], draft.paint) });
      }}>
        <SelectTrigger id={id} className={triggerClassName}><SelectValue>{selected ? labels[selected.id] : t("settings.account.nameStyle.presets.customStyle", { defaultValue: "Custom style" })}</SelectValue></SelectTrigger>
        <SelectContent className="max-h-[min(28rem,var(--radix-select-content-available-height))]">
          <SelectItem value="custom" disabled>{t("settings.account.nameStyle.presets.customStyle", { defaultValue: "Custom style" })}</SelectItem>
          <SelectSeparator />
          {nameStylePresets.map((preset) => <SelectItem key={preset.id} value={preset.id} textValue={labels[preset.id]} className={optionClassName}>
            <NamePresetOption name={name} label={labels[preset.id]} font={preset.font} preset={nameColorPresets[preset.palette]} currentPaint={draft.paint} />
          </SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  </div>;
}

export function NameColorPicker({ name, draft, disabled, onChange }: { name: string; draft: UsernameStyle; disabled: boolean; onChange: (paint: UsernamePaint) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const labels = useNamePresetLabels();
  const selected = nameColorPresetIds.find((key) => matchesNameColorPreset(draft.paint, nameColorPresets[key]));
  const customLabels = {
    default: t("settings.account.nameStyle.default", { defaultValue: "Default" }),
    solid: t("settings.account.nameStyle.presets.customSolid", { defaultValue: "Custom solid" }),
    gradient: t("settings.account.nameStyle.presets.customGradient", { defaultValue: "Custom gradient" }),
  };
  return <div className="flex flex-wrap items-center justify-between gap-3">
    <Label htmlFor={id}>{t("settings.account.nameStyle.paint", { defaultValue: "Name color" })}</Label>
    <Select value={selected ?? draft.paint.kind} disabled={disabled} onValueChange={(value) => {
      if (value === "default") onChange({ kind: "default" });
      else if (value === "solid") onChange({ kind: "solid", color: "#A78BFA" });
      else if (value === "gradient") onChange(paintFromNamePreset({ colors: ["#A78BFA", "#F472B6"] }, draft.paint));
      else {
        const key = nameColorPresetIds.find((key) => key === value);
        if (key) onChange(paintFromNamePreset(nameColorPresets[key], draft.paint));
      }
    }}>
      <SelectTrigger id={id} className={triggerClassName}><SelectValue>{selected ? labels[selected] : customLabels[draft.paint.kind]}</SelectValue></SelectTrigger>
      <SelectContent className="max-h-[min(28rem,var(--radix-select-content-available-height))]">
        <SelectGroup>
          <SelectLabel>{customLabels.default}</SelectLabel>
          <SelectItem value="default">{customLabels.default}</SelectItem>
        </SelectGroup>
        <SelectSeparator />
        <SelectGroup>
          <SelectLabel>{t("settings.account.nameStyle.solid", { defaultValue: "Solid" })}</SelectLabel>
          <SelectItem value="solid">{customLabels.solid}</SelectItem>
          {nameColorPresetIds.filter((key) => nameColorPresets[key].colors.length === 1).map((key) => <SelectItem key={key} value={key} textValue={labels[key]} className={optionClassName}>
            <NamePresetOption name={name} label={labels[key]} font={draft.font} preset={nameColorPresets[key]} currentPaint={draft.paint} />
          </SelectItem>)}
        </SelectGroup>
        <SelectSeparator />
        <SelectGroup>
          <SelectLabel>{t("settings.account.nameStyle.gradient", { defaultValue: "Gradient" })}</SelectLabel>
          <SelectItem value="gradient">{customLabels.gradient}</SelectItem>
          {nameColorPresetIds.filter((key) => nameColorPresets[key].colors.length > 1).map((key) => <SelectItem key={key} value={key} textValue={labels[key]} className={optionClassName}>
            <NamePresetOption name={name} label={labels[key]} font={draft.font} preset={nameColorPresets[key]} currentPaint={draft.paint} />
          </SelectItem>)}
        </SelectGroup>
      </SelectContent>
    </Select>
  </div>;
}
