import { useEffect, useRef, useState, type DragEvent } from "react";
import { ImagePlus, Loader2, Save, Upload, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { discardUploadGrant, openUploadPicker } from "@/core/platform/upload-files";
import type { EmoticonUsage } from "@/core/types";
import { cn } from "@/lib/utils";
import {
  MAX_EMOTICON_UPLOAD_BYTES,
  normalizeShortcodeInput,
  shortcodeFromFilename,
  SUPPORTED_EMOTICON_ACCEPT,
  uniqueShortcode,
  usageLabel,
  validateShortcode,
} from "@/shared/emoticons";
import { ShortcodeInput, useFilePreviewUrl } from "@/shared/emoticon-pack-controls";

export interface StagedEmoticonUpload {
  id: string;
  file: File;
  shortcode: string;
  error: string | null;
}

interface EmoticonBatchAddPanelProps {
  packUsage: EmoticonUsage;
  existingShortcodes: ReadonlySet<string>;
  disabled?: boolean;
  onUploadItem: (shortcode: string, file: File) => Promise<void>;
  onComplete: () => Promise<void>;
  onCancel: () => void;
  onError: (message: string | null) => void;
}

let nextStagedId = 1;

function StagedEmoticonRow({
  item,
  takenShortcodes,
  disabled,
  onChangeShortcode,
  onRemove,
  onSubmit,
}: {
  item: StagedEmoticonUpload;
  takenShortcodes: ReadonlySet<string>;
  disabled: boolean;
  onChangeShortcode: (id: string, value: string) => void;
  onRemove: (id: string) => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const previewUrl = useFilePreviewUrl(item.file);
  const validation = validateShortcode(item.shortcode, takenShortcodes);

  return (
    <div className="flex items-start gap-3 rounded-lg border border-border/70 bg-background/80 p-2.5">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted/50">
        {previewUrl ? (
          <img src={previewUrl} alt={item.file.name} className="h-full w-full object-contain p-0.5" />
        ) : (
          <ImagePlus className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
        )}
      </div>

      <div className="min-w-0 flex-1 space-y-1">
        <ShortcodeInput
          value={item.shortcode}
          error={validation}
          disabled={disabled}
          onChange={(value) => onChangeShortcode(item.id, value)}
          onSubmit={onSubmit}
        />
        <div className="truncate text-xs text-muted-foreground">{item.file.name}</div>
        {item.error && (
          <p role="alert" className="text-xs text-destructive">{item.error}</p>
        )}
      </div>

      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        disabled={disabled}
        aria-label={t("emoticons.batch.removeStaged", {
          defaultValue: "Remove {{name}}",
          name: item.file.name,
        })}
        onClick={() => onRemove(item.id)}
      >
        <X className="h-4 w-4" />
      </Button>
    </div>
  );
}

export function EmoticonBatchAddPanel({
  packUsage,
  existingShortcodes,
  disabled = false,
  onUploadItem,
  onComplete,
  onCancel,
  onError,
}: EmoticonBatchAddPanelProps) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [items, setItems] = useState<StagedEmoticonUpload[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const itemsRef = useRef<StagedEmoticonUpload[]>([]);
  itemsRef.current = items;

  useEffect(() => () => {
    for (const item of itemsRef.current) {
      discardUploadGrant(item.file);
    }
  }, []);

  const isUploading = progress !== null;
  const isDisabled = disabled || isUploading;

  const appendFiles = (fileList: FileList | File[]) => {
    const candidates: File[] = [];
    for (const file of Array.from(fileList)) {
      if (!file.type || file.type.startsWith("image/")) {
        candidates.push(file);
      } else {
        discardUploadGrant(file);
      }
    }
    if (candidates.length === 0) return;

    const incoming: File[] = [];
    let rejectedOversized = 0;
    for (const file of candidates) {
      if (file.size > MAX_EMOTICON_UPLOAD_BYTES) {
        discardUploadGrant(file);
        rejectedOversized += 1;
      } else {
        incoming.push(file);
      }
    }
    if (rejectedOversized > 0) {
      onError(t("emoticons.validation.fileTooLarge", {
        defaultValue: "Emoji and sticker images cannot exceed 8 MiB.",
      }));
    } else {
      onError(null);
    }
    if (incoming.length === 0) return;

    setItems((current) => {
      const taken = new Set<string>(existingShortcodes);
      for (const entry of current) {
        const normalized = normalizeShortcodeInput(entry.shortcode);
        if (normalized) taken.add(normalized);
      }

      const added: StagedEmoticonUpload[] = incoming.map((file) => {
        const base = shortcodeFromFilename(file.name);
        const shortcode = uniqueShortcode(base, taken);
        taken.add(shortcode);
        return {
          id: `staged-${nextStagedId++}`,
          file,
          shortcode,
          error: null,
        };
      });
      return [...current, ...added];
    });
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (isDisabled) return;
    if (event.dataTransfer.files?.length) {
      appendFiles(event.dataTransfer.files);
    }
  };

  const takenForItem = (itemId: string): Set<string> => {
    const taken = new Set<string>(existingShortcodes);
    for (const other of items) {
      if (other.id === itemId) continue;
      const normalized = normalizeShortcodeInput(other.shortcode);
      if (normalized) taken.add(normalized);
    }
    return taken;
  };

  const allValid = items.length > 0 && items.every(
    (item) => validateShortcode(item.shortcode, takenForItem(item.id)) === null,
  );

  const handleSubmit = async () => {
    if (!allValid || isDisabled) return;
    onError(null);
    const snapshot = [...items];
    const failed: StagedEmoticonUpload[] = [];
    let succeeded = 0;

    setProgress({ done: 0, total: snapshot.length });
    try {
      for (let index = 0; index < snapshot.length; index += 1) {
        const item = snapshot[index]!;
        const shortcode = normalizeShortcodeInput(item.shortcode);
        try {
          await onUploadItem(shortcode, item.file);
          succeeded += 1;
        } catch (error) {
          failed.push({
            ...item,
            shortcode,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        setProgress({ done: index + 1, total: snapshot.length });
      }

      if (succeeded > 0) {
        await onComplete();
      }

      if (failed.length === 0) {
        setItems([]);
        onCancel();
      } else {
        setItems(failed);
        if (succeeded > 0) {
          onError(t("emoticons.batch.partialFailure", {
            defaultValue: "Added {{succeeded}} emoji, but {{failed}} could not be uploaded.",
            succeeded,
            failed: failed.length,
          }));
        }
      }
    } finally {
      setProgress(null);
    }
  };

  const submitLabel = items.length > 1
    ? t("emoticons.batch.addMany", { defaultValue: "Add {{count}} Emoji", count: items.length })
    : t("emoticons.batch.addOne", { defaultValue: "Add Emoji" });

  return (
    <div className="space-y-3 rounded-xl border border-border/80 bg-muted/20 p-3.5">
      <div
        onDragOver={(event) => {
          event.preventDefault();
          if (!isDisabled) setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className={cn(
          "flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border/80 bg-background/70 px-4 py-3.5 transition-colors",
          isDragging && "border-primary bg-primary/5",
        )}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={SUPPORTED_EMOTICON_ACCEPT}
          disabled={isDisabled}
          className="sr-only"
          onClick={(event) => {
            openUploadPicker(
              event,
              "emoticon",
              files => appendFiles(files),
              message => onError(message),
            );
          }}
          onChange={(event) => {
            if (event.target.files?.length) appendFiles(event.target.files);
            event.target.value = "";
          }}
        />
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent/70 text-muted-foreground">
            <Upload className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {t("emoticons.batch.dropTitle", { defaultValue: "Drop images here to add to this pack" })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("emoticons.batch.dropDescription", {
                defaultValue: "Select one or multiple PNG, GIF, WebP, or JPEG files up to 8 MiB. Shortcodes are filled from filenames and use {{usage}}.",
                usage: usageLabel(packUsage),
              })}
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isDisabled}
          onClick={() => fileInputRef.current?.click()}
        >
          <ImagePlus className="h-3.5 w-3.5" />
          {t("emoticons.batch.chooseImages", { defaultValue: "Choose Images" })}
        </Button>
      </div>

      {items.length > 0 && (
        <div className="grid gap-2.5 sm:grid-cols-2">
          {items.map((item) => (
            <StagedEmoticonRow
              key={item.id}
              item={item}
              takenShortcodes={takenForItem(item.id)}
              disabled={isDisabled}
              onChangeShortcode={(id, value) => {
                setItems((current) => current.map((entry) => (
                  entry.id === id ? { ...entry, shortcode: value, error: null } : entry
                )));
              }}
              onRemove={(id) => {
                setItems((current) => {
                  const removed = current.find((entry) => entry.id === id);
                  if (removed) discardUploadGrant(removed.file);
                  return current.filter((entry) => entry.id !== id);
                });
              }}
              onSubmit={() => { void handleSubmit(); }}
            />
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          onClick={() => { void handleSubmit(); }}
          disabled={isDisabled || !allValid}
        >
          {isUploading ? (
            <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
          ) : (
            <Save className="h-4 w-4" />
          )}
          {progress
            ? t("emoticons.batch.uploadingProgress", {
              defaultValue: "Adding {{done}} of {{total}}…",
              done: progress.done,
              total: progress.total,
            })
            : submitLabel}
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={isUploading}
          onClick={() => {
            for (const item of items) {
              discardUploadGrant(item.file);
            }
            setItems([]);
            onCancel();
          }}
        >
          {t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
      </div>
    </div>
  );
}
