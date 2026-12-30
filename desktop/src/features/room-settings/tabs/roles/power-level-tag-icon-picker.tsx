import { useRef, useState, type DragEvent, type ReactNode } from "react";
import { ImagePlus, Loader2, Smile, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { openUploadPicker } from "@/core/platform/upload-files";
import type { PowerLevelTagIcon as TagIconDto } from "@/core/types";
import { PowerLevelTagIcon as TagIconView } from "@/features/room-members";
import { cn } from "@/lib/utils";
import {
  FloatingEmojiPickerPopover,
  type EmojiPickerSelection,
} from "@/shared/emoji-picker";
import {
  SUPPORTED_EMOTICON_ACCEPT,
  type EffectiveEmoticonEntry,
} from "@/shared/emoticons";

export interface PowerLevelTagIconPickerProps {
  clientId: string;
  icon: TagIconDto | null;
  customEmojiShortcode: string | null;
  selectableCustomEmojiEntries: EffectiveEmoticonEntry[];
  emojiPickerOpen: boolean;
  onEmojiPickerOpenChange: (open: boolean) => void;
  busy: boolean;
  uploading: boolean;
  onEmojiSelect: (value: string, selection: EmojiPickerSelection) => void;
  onImageFileSelect: (file: File | null) => Promise<void>;
  onClear: () => void;
  onPickerError?: (message: string) => void;
}

export function PowerLevelTagIconPicker({
  clientId,
  icon,
  customEmojiShortcode,
  selectableCustomEmojiEntries,
  emojiPickerOpen,
  onEmojiPickerOpenChange,
  busy,
  uploading,
  onEmojiSelect,
  onImageFileSelect,
  onClear,
  onPickerError,
}: PowerLevelTagIconPickerProps) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);

  const isNativeEmoji = icon?.kind === "emoji";
  const isCustomEmoji = icon?.kind === "image" && customEmojiShortcode !== null;
  const isEmojiActive = isNativeEmoji || isCustomEmoji;
  const isUploadedImage = icon?.kind === "image" && customEmojiShortcode === null;

  let emojiTriggerContent: ReactNode;
  if (isCustomEmoji) {
    emojiTriggerContent = (
      <>
        <TagIconView clientId={clientId} icon={icon} className="size-4" />
        <span className="max-w-32 truncate">:{customEmojiShortcode}:</span>
      </>
    );
  } else if (isNativeEmoji) {
    emojiTriggerContent = (
      <>
        <TagIconView icon={icon} className="size-4" />
        {t("roomSettings.roleNames.icon.changeEmoji", { defaultValue: "Change emoji" })}
      </>
    );
  } else {
    emojiTriggerContent = (
      <>
        <Smile className="size-4" aria-hidden="true" />
        {t("roomSettings.roleNames.icon.chooseEmoji", { defaultValue: "Choose emoji" })}
      </>
    );
  }

  let uploadButtonContent: ReactNode;
  if (uploading) {
    uploadButtonContent = (
      <>
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        {t("roomSettings.roleNames.icon.uploading", { defaultValue: "Uploading..." })}
      </>
    );
  } else if (isUploadedImage) {
    uploadButtonContent = (
      <>
        <TagIconView clientId={clientId} icon={icon} className="size-4" />
        {t("roomSettings.roleNames.icon.replaceImage", { defaultValue: "Replace image" })}
      </>
    );
  } else {
    uploadButtonContent = (
      <>
        <ImagePlus className="size-4" aria-hidden="true" />
        {t("roomSettings.roleNames.icon.upload", { defaultValue: "Upload image" })}
      </>
    );
  }

  function handleDragEnter(event: DragEvent<HTMLButtonElement>) {
    if (busy) return;
    event.preventDefault();
    setDragActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLButtonElement>) {
    if (busy) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "copy";
    }
    if (!dragActive) setDragActive(true);
  }

  function handleDragLeave(event: DragEvent<HTMLButtonElement>) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragActive(false);
  }

  function handleDrop(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault();
    setDragActive(false);
    if (busy) return;
    const file = event.dataTransfer?.files?.[0] ?? null;
    void onImageFileSelect(file);
  }

  return (
    <div className="flex flex-col gap-2">
      <Label>{t("roomSettings.roleNames.fields.icon", { defaultValue: "Icon" })}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <FloatingEmojiPickerPopover
          open={busy ? false : emojiPickerOpen}
          onOpenChange={onEmojiPickerOpenChange}
          clientId={clientId}
          entries={selectableCustomEmojiEntries}
          onSelect={onEmojiSelect}
          side="right"
          align="end"
          collisionPadding={12}
          modal
          trigger={(
            <Button
              type="button"
              size="default"
              variant={isEmojiActive ? "secondary" : "outline"}
              disabled={busy}
              data-emoji-picker-button=""
              data-slot="role-emoji-trigger"
            >
              {emojiTriggerContent}
            </Button>
          )}
        />

        <input
          ref={fileInputRef}
          type="file"
          accept={SUPPORTED_EMOTICON_ACCEPT}
          aria-label={t("roomSettings.roleNames.icon.uploadInput", {
            defaultValue: "Upload role icon",
          })}
          className="sr-only"
          disabled={busy}
          onClick={(event) => {
            openUploadPicker(
              event,
              "role-icon",
              (files) => {
                void onImageFileSelect(files[0] ?? null);
              },
              (message) => onPickerError?.(message),
            );
          }}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0] ?? null;
            void onImageFileSelect(file).finally(() => {
              if (fileInputRef.current) fileInputRef.current.value = "";
            });
          }}
        />

        <Button
          type="button"
          size="default"
          variant={isUploadedImage ? "secondary" : "outline"}
          disabled={busy}
          data-slot="role-icon-upload"
          className={cn(dragActive && !busy && "bg-primary/10 ring-1 ring-primary")}
          onClick={() => fileInputRef.current?.click()}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {uploadButtonContent}
        </Button>

        {icon !== null && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={busy}
            data-slot="role-icon-clear"
            aria-label={t("roomSettings.roleNames.icon.remove", {
              defaultValue: "Remove icon",
            })}
            onClick={onClear}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        )}
      </div>
    </div>
  );
}
