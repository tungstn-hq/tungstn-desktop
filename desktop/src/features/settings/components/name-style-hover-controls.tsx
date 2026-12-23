import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { UsernameHoverEffect } from "@/generated/bindings";
import { NameStyleHoverColors } from "./name-style-hover-colors";

export function NameStyleHoverControls({ effect, colors, disabled, onChange, onValidity }: {
  effect?: UsernameHoverEffect | null;
  colors?: string[] | null;
  disabled: boolean;
  onChange: (effect: UsernameHoverEffect | undefined, colors?: string[] | null) => void;
  onValidity: (valid: boolean) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const remembered = useRef<{ effect: UsernameHoverEffect; colors?: string[] | null }>({ effect: "soft_glow" });
  if (effect) remembered.current = { effect, colors };
  const options: { value: UsernameHoverEffect; label: string }[] = [
    { value: "soft_glow", label: t("settings.account.nameStyle.hoverGlow", { defaultValue: "Soft glow" }) },
    { value: "shine_sweep", label: t("settings.account.nameStyle.hoverShine", { defaultValue: "Shine sweep" }) },
    { value: "tiny_lift", label: t("settings.account.nameStyle.hoverLift", { defaultValue: "Tiny lift" }) },
    { value: "color_echo", label: t("settings.account.nameStyle.hoverEcho", { defaultValue: "Color echo" }) },
    { value: "spring_pop", label: t("settings.account.nameStyle.hoverSpring", { defaultValue: "Spring pop" }) },
    { value: "prism_snap", label: t("settings.account.nameStyle.hoverPrism", { defaultValue: "Prism snap" }) },
    { value: "micro_tilt", label: t("settings.account.nameStyle.hoverTilt", { defaultValue: "Micro tilt" }) },
    { value: "soft_text_roll", label: t("settings.account.nameStyle.hoverRoll", { defaultValue: "Soft text roll" }) },
    { value: "dimensional_roll", label: t("settings.account.nameStyle.hoverDimensional", { defaultValue: "Dimensional roll" }) },
    { value: "liquid_fill", label: t("settings.account.nameStyle.hoverLiquid", { defaultValue: "Liquid fill" }) },
    { value: "diagonal_color_wipe", label: t("settings.account.nameStyle.hoverDiagonal", { defaultValue: "Diagonal color wipe" }) },
    { value: "duotone_split", label: t("settings.account.nameStyle.hoverDuotone", { defaultValue: "Duotone split" }) },
  ];
  return <div className="space-y-3">
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor={`${id}-enabled`}>{t("settings.account.nameStyle.hoverEnabled", { defaultValue: "Hover effect" })}</Label>
      <Switch id={`${id}-enabled`} checked={Boolean(effect)} disabled={disabled} onCheckedChange={(checked) => {
        onValidity(true);
        onChange(checked ? remembered.current.effect : undefined, checked ? remembered.current.colors : undefined);
      }} />
    </div>
    {effect && <>
      <Select value={effect} disabled={disabled} onValueChange={(value) => {
        const next = options.find((option) => option.value === value)?.value;
        if (next) { onValidity(true); onChange(next, colors); }
      }}>
        <SelectTrigger className="w-full sm:ml-auto sm:w-72" aria-label={t("settings.account.nameStyle.hoverStyle", { defaultValue: "Hover style" })}><SelectValue /></SelectTrigger>
        <SelectContent className="max-h-[min(20rem,var(--radix-select-content-available-height))]">{options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent>
      </Select>
      <NameStyleHoverColors key={effect} effect={effect} colors={colors} disabled={disabled} onChange={(next) => onChange(effect, next)} onValidity={onValidity} />
    </>}
  </div>;
}
