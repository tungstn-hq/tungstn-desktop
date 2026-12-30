import { useId, type ClipboardEvent, type KeyboardEvent } from "react";
import { Check, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  ColorPickerPopover,
  ROLE_QUICK_COLOR_PRESETS,
  contrastInkForHex,
  normalizeHexColor,
} from "@/components/ui/color-picker";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export interface PowerLevelTagColorFieldProps {
  color: string;
  validFullHex: string | null;
  invalidColor: boolean;
  busy: boolean;
  pickerOpen: boolean;
  contrastFooterNote?: string;
  onPickerOpenChange: (open: boolean) => void;
  onColorChange: (nextColor: string) => void;
  onPreviewChange: (previewHex: string | null) => void;
}

export function PowerLevelTagColorField({
  color,
  validFullHex,
  invalidColor,
  busy,
  pickerOpen,
  contrastFooterNote,
  onPickerOpenChange,
  onColorChange,
  onPreviewChange,
}: PowerLevelTagColorFieldProps) {
  const { t } = useTranslation();
  const colorId = useId();
  const colorErrorId = useId();

  function handleInlineHexPaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData?.getData("text") ?? "";
    const normalized = normalizeHexColor(pasted);
    if (!normalized) return;
    event.preventDefault();
    onColorChange(normalized);
  }

  function handleInlineHexBlur() {
    const trimmed = color.trim();
    if (trimmed.length === 0) {
      if (color.length > 0) onColorChange("");
      return;
    }
    const normalized = normalizeHexColor(trimmed);
    if (normalized && normalized !== color) {
      onColorChange(normalized);
    }
  }

  function handleInlineHexKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    const trimmed = color.trim();
    if (trimmed.length === 0) return;
    const normalized = normalizeHexColor(trimmed);
    if (normalized && normalized !== trimmed.toUpperCase()) {
      event.preventDefault();
      onColorChange(normalized);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={colorId}>
        {t("roomSettings.roleNames.fields.color", { defaultValue: "Color" })}
      </Label>

      <div className="flex items-center gap-2">
        <ColorPickerPopover
          side="right"
          align="center"
          collisionPadding={12}
          modal
          open={busy ? false : pickerOpen}
          onOpenChange={onPickerOpenChange}
          value={validFullHex}
          onChange={onColorChange}
          onPreviewChange={onPreviewChange}
          disabled={busy}
          ariaLabel={t("roomSettings.roleNames.fields.colorPicker", {
            defaultValue: "Pick role color",
          })}
          footerNote={contrastFooterNote}
        />

        <Input
          id={colorId}
          type="text"
          spellCheck={false}
          autoComplete="off"
          disabled={busy}
          maxLength={7}
          aria-invalid={invalidColor}
          aria-describedby={invalidColor ? colorErrorId : undefined}
          value={color}
          placeholder="#30A46C"
          className="w-28 font-mono text-xs uppercase"
          onPaste={handleInlineHexPaste}
          onChange={(event) => onColorChange(event.currentTarget.value)}
          onKeyDown={handleInlineHexKeyDown}
          onBlur={handleInlineHexBlur}
        />

        {color.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={busy}
            data-slot="role-color-clear"
            aria-label={t("roomSettings.roleNames.fields.clearColor", {
              defaultValue: "Clear color",
            })}
            onClick={() => onColorChange("")}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>

      {invalidColor && (
        <p id={colorErrorId} role="alert" className="text-xs text-destructive">
          {t("roomSettings.roleNames.errors.invalidColor", {
            defaultValue: "Enter a 6-digit hex color, such as #30A46C.",
          })}
        </p>
      )}

      <div
        role="group"
        aria-label={t("roomSettings.roleNames.fields.quickColors", {
          defaultValue: "Quick role colors",
        })}
        className="flex flex-wrap items-center gap-2 pt-0.5"
      >
        {ROLE_QUICK_COLOR_PRESETS.map((preset) => {
          const isSelected = validFullHex !== null && preset.hex === validFullHex;
          const presetLabel = `${preset.label} (${preset.hex})`;
          return (
            <Button
              key={preset.hex}
              type="button"
              variant="ghost"
              size="inline"
              disabled={busy}
              data-slot="role-quick-color"
              aria-label={presetLabel}
              aria-pressed={isSelected}
              title={presetLabel}
              className={cn(
                "relative size-6 shrink-0 rounded-full p-0 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card",
                isSelected
                  ? "ring-2 ring-ring ring-offset-2 ring-offset-card"
                  : "hover:ring-2 hover:ring-foreground/35 hover:ring-offset-1 hover:ring-offset-card",
              )}
              onClick={() => onColorChange(preset.hex)}
            >
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-inset ring-foreground/15"
                style={{ backgroundColor: preset.hex, forcedColorAdjust: "none" }}
              />
              {isSelected && (
                <Check
                  aria-hidden="true"
                  className="relative z-10 size-3.5 stroke-[2.75]"
                  style={{ color: contrastInkForHex(preset.hex) }}
                />
              )}
            </Button>
          );
        })}
      </div>
    </div>
  );
}
