import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import type { UsernameHoverEffect } from "@/generated/bindings";
import { ColorField, ColorRowsHeader } from "./name-style-paint-controls";

const colorCounts: Partial<Record<UsernameHoverEffect, number>> = {
  soft_glow: 2, shine_sweep: 1, tiny_lift: 1, color_echo: 1,
  prism_snap: 2, liquid_fill: 1, diagonal_color_wipe: 1, duotone_split: 2,
};

export function NameStyleHoverColors({ effect, colors, disabled, onChange, onValidity }: {
  effect: UsernameHoverEffect;
  colors?: string[] | null;
  disabled: boolean;
  onChange: (colors: string[] | undefined) => void;
  onValidity: (valid: boolean) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const count = colorCounts[effect] ?? 0;
  const remembered = useRef(["#FFB85C", "#E990DB"]);
  if (colors) remembered.current = colors;
  const [invalid, setInvalid] = useState<Set<number>>(new Set());
  useEffect(() => { onValidity(invalid.size === 0); }, [invalid, onValidity]);
  if (count === 0) return null;
  const palette = colors?.slice(0, count) ?? [];
  const labels = [t("settings.account.nameStyle.hoverPrimary", { defaultValue: "Effect color" }), t("settings.account.nameStyle.hoverSecondary", { defaultValue: "Second effect color" })];
  return <div className="space-y-3">
    <div className="flex min-w-0 items-center justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <Label htmlFor={id} className="text-sm font-medium text-foreground">{t("settings.account.nameStyle.customHoverColors", { defaultValue: "Custom hover colors" })}</Label>
      </div>
      <Switch id={id} checked={Boolean(colors)} disabled={disabled} onCheckedChange={(checked) => {
        setInvalid(new Set());
        onChange(checked ? Array.from({ length: count }, (_, index) => remembered.current[index] ?? remembered.current[0]!) : undefined);
      }} />
    </div>
    <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card" data-settings-group>
      <ColorRowsHeader actions="remove" />
      {!colors && <p className="px-5 py-3.5 text-sm text-muted-foreground">{t("settings.account.nameStyle.hoverAutomatic", { defaultValue: "Uses the effect’s automatic colors." })}</p>}
      {palette.map((color, index) => <ColorField key={index} color={color} disabled={disabled} actionLayout="remove"
        label={labels[index]!}
        onValidity={(valid) => setInvalid((current) => { const next = new Set(current); if (valid) next.delete(index); else next.add(index); return next; })}
        onChange={(value) => onChange(palette.map((old, position) => position === index ? value : old))}
        actions={<Button type="button" variant="destructive-ghost" size="icon" className="size-8" aria-label={t("settings.account.nameStyle.removeColor", { defaultValue: "Remove color" })} disabled={disabled || invalid.size > 0} onClick={() => {
          const next = palette.filter((_, position) => position !== index);
          setInvalid(new Set());
          onChange(next.length ? next : undefined);
        }}><Trash2 className="size-4" /></Button>} />)}
      {invalid.size > 0 && <p role="alert" className="px-5 py-3.5 text-sm text-destructive">{t("settings.account.nameStyle.hexHelp", { defaultValue: "Enter a six-digit hex color, such as #A78BFA." })}</p>}
      <div className="bg-background/20">
        <Button type="button" variant="ghost" className="w-full justify-center rounded-none border-0 text-muted-foreground" disabled={disabled || invalid.size > 0 || palette.length >= count} onClick={() => onChange([...palette, remembered.current[palette.length] ?? "#E990DB"])}><Plus className="size-4" />{t("settings.account.nameStyle.addColor", { defaultValue: "Add color" })}</Button>
      </div>
    </div>
  </div>;
}
