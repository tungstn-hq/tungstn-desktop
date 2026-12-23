import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { discardUploadGrant } from "@/core/platform/upload-files";
import * as roomBridge from "@/core/bridge/rooms";
import type { PowerLevelTag, PowerLevelTagIcon, PowerLevelTagInput } from "@/core/types";
import { validHex } from "@/features/profile";
import { MAX_ROLE_ICON_UPLOAD_BYTES } from "@/shared/emoticons";
import {
  PowerLevelTagIconPicker,
  type TagIconMode,
} from "./power-level-tag-icon-picker";

const MIN_POWER_LEVEL = -9007199254740991;
const MAX_POWER_LEVEL = 9007199254740991;

export interface PowerLevelTagDialogProps {
  open: boolean;
  clientId: string;
  roomId: string;
  editingTag: PowerLevelTag | null;
  initialLevel?: number | null;
  existingLevels: readonly number[];
  suggestedLevels: readonly number[];
  resolveReturnFocus: () => HTMLElement | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (originalLevel: number | null, nextTag: PowerLevelTagInput) => Promise<void>;
}

function parseLevelInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < MIN_POWER_LEVEL || value > MAX_POWER_LEVEL) {
    return null;
  }
  return value;
}

export function PowerLevelTagDialog({
  open,
  clientId,
  roomId,
  editingTag,
  initialLevel = null,
  existingLevels,
  suggestedLevels,
  resolveReturnFocus,
  onOpenChange,
  onSubmit,
}: PowerLevelTagDialogProps) {
  const { t } = useTranslation();
  const nameId = useId();
  const levelId = useId();
  const colorId = useId();
  const datalistId = useId();

  const [name, setName] = useState("");
  const [levelText, setLevelText] = useState("");
  const [color, setColor] = useState("");
  const [iconMode, setIconMode] = useState<TagIconMode>("none");
  const [emojiValue, setEmojiValue] = useState("");
  const [imageIcon, setImageIcon] = useState<Extract<PowerLevelTagIcon, { kind: "image" }> | null>(null);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(editingTag?.name ?? "");
    const nextLevel = editingTag?.level ?? initialLevel;
    setLevelText(nextLevel !== null && nextLevel !== undefined ? String(nextLevel) : "");
    setColor(editingTag?.color ?? "");
    if (editingTag?.icon?.kind === "emoji") {
      setIconMode("emoji");
      setEmojiValue(editingTag.icon.value);
      setImageIcon(null);
    } else if (editingTag?.icon?.kind === "image") {
      setIconMode("image");
      setEmojiValue("");
      setImageIcon(editingTag.icon);
    } else {
      setIconMode("none");
      setEmojiValue("");
      setImageIcon(null);
    }
    setError(null);
  }, [editingTag, initialLevel, open]);

  const parsedLevel = parseLevelInput(levelText);
  const duplicateLevel = parsedLevel !== null
    && existingLevels.some((existing) => existing === parsedLevel && existing !== editingTag?.level);
  const trimmedColor = color.trim();
  const invalidColor = trimmedColor.length > 0 && !validHex(trimmedColor);
  const busy = saving || uploading;

  async function handleFileSelect(file: File | null) {
    if (!file) return;
    if (file.size > MAX_ROLE_ICON_UPLOAD_BYTES) {
      discardUploadGrant(file);
      setError(t("roomSettings.roleNames.errors.iconTooLarge", {
        defaultValue: "Role icon images cannot exceed 8 MiB.",
      }));
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const mimeType = file.type || "application/octet-stream";
      const mxc = await roomBridge.uploadPowerLevelTagIconFile(
        clientId,
        roomId,
        file,
      );
      setImageIcon({
        kind: "image",
        mxc,
        width: null,
        height: null,
        mimetype: mimeType,
      });
      setIconMode("image");
    } catch (cause) {
      discardUploadGrant(file);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setUploading(false);
    }
  }

  async function handleSave() {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t("roomSettings.roleNames.errors.emptyName", { defaultValue: "Enter a role name." }));
      return;
    }
    if (parsedLevel === null) {
      setError(t("roomSettings.roleNames.errors.invalidLevel", { defaultValue: "Enter a whole number power level." }));
      return;
    }
    if (duplicateLevel) {
      setError(t("roomSettings.roleNames.errors.duplicateLevel", {
        defaultValue: "Level {{level}} already has a role name.",
        level: parsedLevel,
      }));
      return;
    }
    if (invalidColor) {
      setError(t("roomSettings.roleNames.errors.invalidColor", {
        defaultValue: "Enter a six-digit hex color, such as #E5484D.",
      }));
      return;
    }

    let nextIcon: PowerLevelTagIcon | null = null;
    if (iconMode === "emoji" && emojiValue.trim().length > 0) {
      nextIcon = { kind: "emoji", value: emojiValue.trim() };
    } else if (iconMode === "image" && imageIcon) {
      nextIcon = imageIcon;
    }

    setSaving(true);
    setError(null);
    try {
      await onSubmit(editingTag?.level ?? null, {
        level: parsedLevel,
        name: trimmedName,
        color: trimmedColor.length > 0 ? trimmedColor : null,
        icon: nextIcon,
      });
      onOpenChange(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  }

  const dialogTitle = editingTag
    ? t("roomSettings.roleNames.editTitle", { defaultValue: "Edit role name" })
    : t("roomSettings.roleNames.addTitle", { defaultValue: "Add role name" });

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent
        className="max-h-[90vh] w-[min(30rem,95vw)] overflow-y-auto"
        onCloseAutoFocus={(event) => {
          const target = resolveReturnFocus();
          if (target) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription>
            {t("roomSettings.roleNames.dialogDescription", {
              defaultValue: "Labels describe a numeric power level without changing what members can do.",
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor={nameId}>
              {t("roomSettings.roleNames.fields.name", { defaultValue: "Role name" })}
            </Label>
            <Input
              id={nameId}
              maxLength={64}
              disabled={busy}
              value={name}
              placeholder={t("roomSettings.roleNames.fields.namePlaceholder", { defaultValue: "Helper" })}
              onChange={(event) => { setName(event.currentTarget.value); setError(null); }}
            />
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor={levelId}>
              {t("roomSettings.roleNames.fields.level", { defaultValue: "Power level" })}
            </Label>
            <Input
              id={levelId}
              type="number"
              step={1}
              list={datalistId}
              disabled={busy}
              aria-invalid={duplicateLevel || (levelText.trim().length > 0 && parsedLevel === null)}
              value={levelText}
              onChange={(event) => { setLevelText(event.currentTarget.value); setError(null); }}
            />
            <datalist id={datalistId}>
              {suggestedLevels.map((suggested) => (
                <option key={suggested} value={suggested} />
              ))}
            </datalist>
            {duplicateLevel && (
              <p role="alert" className="text-xs text-destructive">
                {t("roomSettings.roleNames.errors.duplicateLevel", {
                  defaultValue: "Level {{level}} already has a role name.",
                  level: parsedLevel,
                })}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor={colorId}>
              {t("roomSettings.roleNames.fields.color", { defaultValue: "Color" })}
            </Label>
            <div className="flex items-center gap-2">
              <Input
                type="color"
                aria-label={t("roomSettings.roleNames.fields.colorPicker", { defaultValue: "Pick role color" })}
                disabled={busy}
                value={validHex(trimmedColor) ? trimmedColor : "#6366f1"}
                onChange={(event) => { setColor(event.currentTarget.value.toUpperCase()); setError(null); }}
                className="size-9 shrink-0 cursor-pointer appearance-none overflow-hidden rounded-full border-0 p-0 shadow-none [&::-webkit-color-swatch-wrapper]:p-0 [&::-webkit-color-swatch]:rounded-full [&::-webkit-color-swatch]:border-0 [&::-moz-color-swatch]:rounded-full [&::-moz-color-swatch]:border-0"
              />
              <Input
                id={colorId}
                disabled={busy}
                maxLength={7}
                aria-invalid={invalidColor}
                value={color}
                placeholder="#30A46C"
                className="w-28 font-mono text-xs"
                onChange={(event) => { setColor(event.currentTarget.value); setError(null); }}
              />
              {color.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => setColor("")}
                >
                  {t("common.actions.clear", { defaultValue: "Clear" })}
                </Button>
              )}
            </div>
          </div>

          <PowerLevelTagIconPicker
            clientId={clientId}
            iconMode={iconMode}
            emojiValue={emojiValue}
            imageIcon={imageIcon}
            busy={busy}
            uploading={uploading}
            onModeChange={setIconMode}
            onEmojiChange={(value) => { setEmojiValue(value); setError(null); }}
            onImageFileSelect={handleFileSelect}
            onImageClear={() => setImageIcon(null)}
            onPickerError={setError}
          />
        </div>

        {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}

        <DialogFooter className="mt-4">
          <DialogClose asChild>
            <Button variant="ghost" disabled={busy}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </DialogClose>
          <Button
            type="button"
            disabled={busy || duplicateLevel || invalidColor}
            onClick={() => void handleSave()}
          >
            {saving
              ? t("common.actions.saving", { defaultValue: "Saving..." })
              : t("common.actions.save", { defaultValue: "Save" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function DeletePowerLevelTagDialog({
  tag,
  pending,
  resolveReturnFocus,
  onOpenChange,
  onConfirm,
}: {
  tag: PowerLevelTag | null;
  pending: boolean;
  resolveReturnFocus: () => HTMLElement | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useTranslation();
  return (
    <Dialog open={tag !== null} onOpenChange={(next) => { if (!pending) onOpenChange(next); }}>
      <DialogContent
        className="w-[min(26rem,95vw)]"
        onCloseAutoFocus={(event) => {
          const target = resolveReturnFocus();
          if (target) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {t("roomSettings.roleNames.deleteTitle", {
              defaultValue: "Remove role name “{{name}}”?",
              name: tag?.name ?? "",
            })}
          </DialogTitle>
          <DialogDescription>
            {t("roomSettings.roleNames.deleteDescription", {
              defaultValue:
                "This removes only the label for level {{level}}. Members keep their current power level and permissions.",
              level: tag?.level ?? 0,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="ghost" disabled={pending}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="destructive"
            disabled={pending}
            onClick={() => void onConfirm()}
          >
            {pending
              ? t("common.actions.saving", { defaultValue: "Saving..." })
              : t("roomSettings.roleNames.deleteConfirm", { defaultValue: "Remove name" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
