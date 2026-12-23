import { openUploadPicker } from "@/core/platform/upload-files";
import { useId, useRef, useState } from "react";
import { ImagePlus, Smile, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import Picker from "@emoji-mart/react";
import data from "@emoji-mart/data";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { PowerLevelTagIcon } from "@/core/types";
import { PowerLevelTagIcon as TagIconView } from "@/features/room-members";
import { SUPPORTED_EMOTICON_ACCEPT } from "@/shared/emoticons";

const QUICK_EMOJIS = ["👑", "🛡️", "🛠️", "⭐", "🔥", "🎯", "💬", "🔇"];

export type TagIconMode = "none" | "emoji" | "image";

export interface PowerLevelTagIconPickerProps {
  clientId: string;
  iconMode: TagIconMode;
  emojiValue: string;
  imageIcon: Extract<PowerLevelTagIcon, { kind: "image" }> | null;
  busy: boolean;
  uploading: boolean;
  onModeChange: (mode: TagIconMode) => void;
  onEmojiChange: (value: string) => void;
  onImageFileSelect: (file: File | null) => Promise<void>;
  onImageClear: () => void;
  onPickerError?: (message: string) => void;
}

export function PowerLevelTagIconPicker({
  clientId,
  iconMode,
  emojiValue,
  imageIcon,
  busy,
  uploading,
  onModeChange,
  onEmojiChange,
  onImageFileSelect,
  onImageClear,
  onPickerError,
}: PowerLevelTagIconPickerProps) {
  const { t } = useTranslation();
  const emojiId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);

  return (
    <div className="space-y-2">
      <Label>{t("roomSettings.roleNames.fields.icon", { defaultValue: "Icon" })}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant={iconMode === "none" ? "secondary" : "outline"}
          disabled={busy}
          onClick={() => { onModeChange("none"); setShowEmojiPicker(false); }}
        >
          {t("roomSettings.roleNames.icon.none", { defaultValue: "None" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={iconMode === "emoji" ? "secondary" : "outline"}
          disabled={busy}
          onClick={() => onModeChange("emoji")}
        >
          <Smile className="size-3.5" aria-hidden="true" />
          {t("roomSettings.roleNames.icon.emoji", { defaultValue: "Emoji" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={iconMode === "image" ? "secondary" : "outline"}
          disabled={busy}
          onClick={() => { onModeChange("image"); setShowEmojiPicker(false); }}
        >
          <ImagePlus className="size-3.5" aria-hidden="true" />
          {t("roomSettings.roleNames.icon.image", { defaultValue: "Image" })}
        </Button>
      </div>

      {iconMode === "emoji" && (
        <div className="space-y-2 rounded-lg border border-border/70 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={emojiId}
              aria-label={t("roomSettings.roleNames.icon.emojiInput", { defaultValue: "Role emoji" })}
              disabled={busy}
              value={emojiValue}
              placeholder="🛠️"
              className="w-28"
              onChange={(event) => onEmojiChange(event.currentTarget.value)}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setShowEmojiPicker((visible) => !visible)}
            >
              {showEmojiPicker
                ? t("roomSettings.roleNames.icon.hidePicker", { defaultValue: "Hide picker" })
                : t("roomSettings.roleNames.icon.chooseEmoji", { defaultValue: "Choose emoji" })}
            </Button>
            {emojiValue && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                disabled={busy}
                aria-label={t("roomSettings.roleNames.icon.clear", { defaultValue: "Clear icon" })}
                onClick={() => onEmojiChange("")}
              >
                <X className="size-4" />
              </Button>
            )}
          </div>
          <div className="flex flex-wrap gap-1">
            {QUICK_EMOJIS.map((preset) => (
              <Button
                key={preset}
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                className="size-8 p-0 text-base"
                onClick={() => { onEmojiChange(preset); setShowEmojiPicker(false); }}
              >
                {preset}
              </Button>
            ))}
          </div>
          {showEmojiPicker && (
            <div className="max-w-full overflow-x-auto rounded-lg border border-border">
              <Picker
                data={data}
                theme={typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark"}
                previewPosition="none"
                skinTonePosition="none"
                onEmojiSelect={(selection: { native?: string }) => {
                  if (selection.native) {
                    onEmojiChange(selection.native);
                    setShowEmojiPicker(false);
                  }
                }}
              />
            </div>
          )}
        </div>
      )}

      {iconMode === "image" && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border/70 p-3">
          <input
            ref={fileInputRef}
            type="file"
            accept={SUPPORTED_EMOTICON_ACCEPT}
            aria-label={t("roomSettings.roleNames.icon.uploadInput", { defaultValue: "Upload role icon" })}
            className="sr-only"
            disabled={busy}
            onClick={(event) => {
              openUploadPicker(
                event,
                "role-icon",
                files => {
                  void onImageFileSelect(files[0] ?? null);
                },
                message => onPickerError?.(message),
              );
            }}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0] ?? null;
              void onImageFileSelect(file).finally(() => {
                if (fileInputRef.current) fileInputRef.current.value = "";
              });
            }}
          />
          {imageIcon && (
            <TagIconView clientId={clientId} icon={imageIcon} className="size-6" />
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading
              ? t("roomSettings.roleNames.icon.uploading", { defaultValue: "Uploading..." })
              : t("roomSettings.roleNames.icon.upload", { defaultValue: "Upload image" })}
          </Button>
          {imageIcon && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={onImageClear}
            >
              {t("common.actions.clear", { defaultValue: "Clear" })}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
