import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ColorPickerPopover, normalizeHexColor } from "@/components/ui/color-picker";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { validHex } from "@/features/profile";
import type { UsernamePaint } from "@/generated/bindings";
import { cn } from "@/lib/utils";

type ColorActions = "none" | "remove" | "reorder";
const colorRowColumns: Record<ColorActions, string> = {
  none: "grid-cols-[minmax(0,1fr)_6rem]",
  remove: "grid-cols-[minmax(0,1fr)_6rem] sm:grid-cols-[minmax(0,1fr)_6rem_2rem]",
  reorder: "grid-cols-[minmax(0,1fr)_6rem] sm:grid-cols-[minmax(0,1fr)_6rem_6.75rem]",
};

export function ColorRowsHeader({ actions = "none" }: { actions?: ColorActions }) {
  const { t } = useTranslation();
  return <div className={cn("grid gap-4 bg-muted/20 px-5 py-3 text-sm font-medium text-muted-foreground", colorRowColumns[actions])}>
    <div>{t("settings.account.nameStyle.colorHeading", { defaultValue: "Color" })}</div>
    <div>{t("settings.account.nameStyle.hexHeading", { defaultValue: "Hex" })}</div>
    {actions !== "none" && <div className="hidden sm:block" aria-hidden="true" />}
  </div>;
}

export interface ColorFieldProps {
  color: string;
  label: string;
  disabled?: boolean;
  actions?: ReactNode;
  actionLayout?: ColorActions;
  onChange: (value: string) => void;
  onValidity: (valid: boolean) => void;
  onPreviewChange?: (hex: string | null) => void;
}

export function ColorField({
  color,
  label,
  disabled,
  actions,
  actionLayout = "none",
  onChange,
  onValidity,
  onPreviewChange,
}: ColorFieldProps) {
  const id = useId();
  const [text, setText] = useState(color);
  const onValidityRef = useRef(onValidity);
  useLayoutEffect(() => {
    onValidityRef.current = onValidity;
  });
  const prevDisabledRef = useRef(Boolean(disabled));

  useEffect(() => {
    setText(color);
  }, [color]);

  useEffect(() => {
    const isDisabled = Boolean(disabled);
    if (isDisabled && !prevDisabledRef.current) {
      setText(color);
      onValidityRef.current(validHex(color));
    }
    prevDisabledRef.current = isDisabled;
  }, [color, disabled]);

  const commitHex = (nextHex: string) => {
    setText(nextHex);
    onChange(nextHex);
    onValidity(true);
  };

  const commitNormalizedInput = () => {
    if (disabled) return;
    const normalized = normalizeHexColor(text);
    if (!normalized) return;
    if (!validHex(text)) {
      commitHex(normalized);
      return;
    }
    if (text !== normalized) {
      setText(normalized);
    }
  };

  const handleHexPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    const pasted = event.clipboardData?.getData("text") ?? "";
    const normalized = normalizeHexColor(pasted);
    if (!normalized) return;
    event.preventDefault();
    commitHex(normalized);
  };

  const handleHexKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (disabled || event.key !== "Enter") return;
    event.preventDefault();
    const normalized = normalizeHexColor(text);
    if (!normalized) {
      onValidity(false);
      return;
    }
    if (!validHex(text)) {
      commitHex(normalized);
      return;
    }
    if (text !== normalized) {
      setText(normalized);
    }
  };

  return (
    <div className={cn("grid min-w-0 items-center gap-x-4 gap-y-2 px-5 py-3.5", colorRowColumns[actionLayout])}>
      <div className="flex min-w-0 items-center gap-3">
        <ColorPickerPopover
          value={validHex(color) ? color.toUpperCase() : null}
          ariaLabel={label}
          disabled={disabled}
          side="right"
          collisionPadding={12}
          onChange={commitHex}
          onPreviewChange={onPreviewChange}
        />
        <Label htmlFor={id} className="min-w-0 break-words text-sm font-medium text-foreground">{label}</Label>
      </div>
      <Input
        id={id}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        aria-invalid={!validHex(text)}
        value={text}
        maxLength={7}
        className="w-24 font-mono text-xs"
        onPaste={handleHexPaste}
        onKeyDown={handleHexKeyDown}
        onBlur={commitNormalizedInput}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setText(value);
          onValidity(validHex(value));
          if (validHex(value)) onChange(value.toUpperCase());
        }}
      />
      {actions && <div className="col-span-2 flex items-center justify-end gap-1.5 sm:col-span-1">{actions}</div>}
    </div>
  );
}

export function NameStylePaintControls({ paint, disabled, onChange, onValidity }: { paint: UsernamePaint; disabled: boolean; onChange: (paint: UsernamePaint) => void; onValidity: (valid: boolean) => void }) {
  const { t } = useTranslation();
  const angleId = useId();
  const [invalid, setInvalid] = useState<Set<number>>(new Set());
  const colors = paint.kind === "solid" ? [paint.color] : paint.kind === "gradient" ? paint.colors : [];
  useEffect(() => { onValidity(invalid.size === 0); }, [invalid, onValidity]);
  const validity = (index: number, valid: boolean) => setInvalid((current) => {
    const next = new Set(current); if (valid) next.delete(index); else next.add(index); return next;
  });
  const stops = (next: string[]) => { if (paint.kind === "gradient") { setInvalid(new Set()); onChange({ ...paint, colors: next }); } };
  if (paint.kind === "default") return null;
  return <div className="space-y-3">
    <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card" data-settings-group>
      <ColorRowsHeader actions={paint.kind === "gradient" ? "reorder" : "none"} />
      {colors.map((color, index) => <ColorField key={index} color={color} disabled={disabled}
        label={t("settings.account.nameStyle.color", { defaultValue: "Color {{number}}", number: index + 1 })}
        actionLayout={paint.kind === "gradient" ? "reorder" : "none"}
        onValidity={(valid) => validity(index, valid)} onChange={(value) => {
          if (paint.kind === "solid") onChange({ kind: "solid", color: value });
          else if (paint.kind === "gradient") onChange({ ...paint, colors: colors.map((old, position) => position === index ? value : old) });
        }}
        actions={paint.kind === "gradient" && <>
          <Button type="button" variant="ghost" size="icon" className="size-8" disabled={disabled || invalid.size > 0 || index === 0} aria-label={t("settings.account.nameStyle.moveEarlier", { defaultValue: "Move color {{number}} earlier", number: index + 1 })} onClick={() => { const next = [...colors]; [next[index - 1], next[index]] = [next[index]!, next[index - 1]!]; stops(next); }}><ArrowUp className="size-4" /></Button>
          <Button type="button" variant="ghost" size="icon" className="size-8" disabled={disabled || invalid.size > 0 || index === colors.length - 1} aria-label={t("settings.account.nameStyle.moveLater", { defaultValue: "Move color {{number}} later", number: index + 1 })} onClick={() => { const next = [...colors]; [next[index + 1], next[index]] = [next[index]!, next[index + 1]!]; stops(next); }}><ArrowDown className="size-4" /></Button>
          <Button type="button" variant="destructive-ghost" size="icon" className="size-8" aria-label={t("settings.account.nameStyle.removeColor", { defaultValue: "Remove color" })} disabled={disabled || invalid.size > 0 || colors.length <= 2} onClick={() => stops(colors.filter((_, position) => position !== index))}><Trash2 className="size-4" /></Button>
        </>}
      />)}
      {invalid.size > 0 && <p role="alert" className="px-5 py-3.5 text-sm text-destructive">{t("settings.account.nameStyle.hexHelp", { defaultValue: "Enter a six-digit hex color, such as #A78BFA." })}</p>}
      {paint.kind === "gradient" && <div className="bg-background/20">
        <Button type="button" variant="ghost" className="w-full justify-center rounded-none border-0 text-muted-foreground" disabled={disabled || invalid.size > 0 || colors.length >= 4} onClick={() => stops([...colors, "#60A5FA"])}><Plus className="size-4" />{t("settings.account.nameStyle.addColor", { defaultValue: "Add color" })}</Button>
      </div>}
    </div>
    {paint.kind === "gradient" && (paint.animation.kind === "none" || paint.animation.kind === "shift") && <div className="space-y-3">
      <Label id={angleId}>{t("settings.account.nameStyle.angle", { defaultValue: "Angle: {{angle}}°", angle: paint.angle_deg })}</Label>
      <Slider aria-labelledby={angleId} min={0} max={359} step={1} value={[paint.angle_deg]} disabled={disabled} onValueChange={([angle]) => { if (angle !== undefined) onChange({ ...paint, angle_deg: angle }); }} />
    </div>}
  </div>;
}
