import { useEffect, useId, useRef, useState, type DragEvent, type ReactNode } from "react";
import { Check, Copy, ImagePlus, Upload, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { discardUploadGrant, openUploadPicker } from "@/core/platform/upload-files";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import {
  MAX_EMOTICON_UPLOAD_BYTES,
  normalizeShortcodeInput,
  SUPPORTED_EMOTICON_ACCEPT,
  type ShortcodeValidationError,
} from "@/shared/emoticons";

export function useFilePreviewUrl(file: File | null): string | null {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!file || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      setPreviewUrl(null);
      return undefined;
    }
    const nextUrl = URL.createObjectURL(file);
    setPreviewUrl(nextUrl);
    return () => {
      URL.revokeObjectURL(nextUrl);
    };
  }, [file]);

  return previewUrl;
}

export function useShortcodeErrorMessage(error: ShortcodeValidationError): string | null {
  const { t } = useTranslation();
  if (error === "invalid") {
    return t("emoticons.validation.shortcodeInvalid", {
      defaultValue: "Use letters, numbers, underscores, hyphens, or plus signs (no spaces).",
    });
  }
  if (error === "duplicate") {
    return t("emoticons.validation.shortcodeDuplicate", {
      defaultValue: "That shortcode already exists in this pack.",
    });
  }
  return null;
}

interface EmoticonImageDropzoneProps {
  file: File | null;
  currentImageUrl?: string | null;
  currentImageAlt?: string;
  label: string;
  helperText?: string;
  disabled?: boolean;
  compact?: boolean;
  onFileChange: (file: File | null) => void;
  onError?: (message: string | null) => void;
}

export function EmoticonImageDropzone({
  file,
  currentImageUrl,
  currentImageAlt = "",
  label,
  helperText,
  disabled = false,
  compact = false,
  onFileChange,
  onError,
}: EmoticonImageDropzoneProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const inputId = useId();
  const [isDragging, setIsDragging] = useState(false);
  const previewUrl = useFilePreviewUrl(file);
  const displayUrl = previewUrl ?? currentImageUrl ?? null;

  const selectFile = (nextFile: File | null) => {
    if (nextFile && nextFile.size > MAX_EMOTICON_UPLOAD_BYTES) {
      discardUploadGrant(nextFile);
      onError?.(t("emoticons.validation.fileTooLarge", {
        defaultValue: "Emoji and sticker images cannot exceed 8 MiB.",
      }));
      return;
    }
    if (file && file !== nextFile) {
      discardUploadGrant(file);
    }
    onError?.(null);
    onFileChange(nextFile);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (disabled) return;
    const dropped = event.dataTransfer.files?.[0] ?? null;
    if (dropped && dropped.type.startsWith("image/")) {
      selectFile(dropped);
    }
  };

  return (
    <div
      onDragOver={(event) => {
        event.preventDefault();
        if (!disabled) setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={handleDrop}
      className={cn(
        "flex items-center gap-3 rounded-xl border border-dashed border-border/80 bg-background/60 transition-colors",
        compact ? "p-2.5" : "p-3",
        isDragging && "border-primary bg-primary/5",
        disabled && "opacity-60",
      )}
    >
      <input
        ref={inputRef}
        id={inputId}
        type="file"
        accept={SUPPORTED_EMOTICON_ACCEPT}
        disabled={disabled}
        className="sr-only"
        onClick={(event) => {
          openUploadPicker(
            event,
            "emoticon",
            files => selectFile(files[0] ?? null),
            message => onError?.(message),
          );
        }}
        onChange={(event) => {
          selectFile(event.target.files?.[0] ?? null);
          event.target.value = "";
        }}
      />
      <div
        className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden rounded-xl border border-border/60 bg-muted/50",
          compact ? "h-11 w-11" : "h-14 w-14",
        )}
      >
        {displayUrl ? (
          <img
            src={displayUrl}
            alt={file?.name ?? currentImageAlt}
            className="h-full w-full object-contain p-1"
          />
        ) : (
          <ImagePlus className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
        )}
      </div>

      <div className="min-w-0 flex-1 space-y-1">
        <div className="truncate text-xs font-medium text-foreground">
          {file ? file.name : label}
        </div>
        <div className="text-xs text-muted-foreground">
          {helperText ?? t("emoticons.upload.formatHint", {
            defaultValue: "PNG, GIF, WebP, or JPEG up to 8 MiB. Drag and drop or browse.",
          })}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={() => inputRef.current?.click()}
        >
          <Upload className="h-3.5 w-3.5" />
          {file || currentImageUrl
            ? t("emoticons.upload.change", { defaultValue: "Change" })
            : t("emoticons.upload.choose", { defaultValue: "Choose" })}
        </Button>
        {file && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            aria-label={t("emoticons.upload.clearSelected", { defaultValue: "Remove selected image" })}
            onClick={() => selectFile(null)}
          >
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>
    </div>
  );
}

interface ShortcodeInputProps {
  value: string;
  onChange: (value: string) => void;
  error?: ShortcodeValidationError;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  onSubmit?: () => void;
  onCancel?: () => void;
  autoFocus?: boolean;
}

export function ShortcodeInput({
  value,
  onChange,
  error = null,
  disabled = false,
  placeholder,
  ariaLabel,
  onSubmit,
  onCancel,
  autoFocus = false,
}: ShortcodeInputProps) {
  const { t } = useTranslation();
  const errorMessage = useShortcodeErrorMessage(error);
  const showError = error === "invalid" || error === "duplicate";

  return (
    <div className="space-y-1">
      <div className="relative flex items-center">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 font-mono text-xs text-muted-foreground"
        >
          :
        </span>
        <Input
          value={value}
          disabled={disabled}
          autoFocus={autoFocus}
          aria-label={ariaLabel ?? t("emoticons.fields.shortcode", { defaultValue: "Shortcode" })}
          aria-invalid={showError || undefined}
          placeholder={placeholder ?? t("emoticons.placeholders.shortcode", { defaultValue: "party_cat" })}
          className={cn(
            "pl-5 pr-5 font-mono text-xs",
            showError && "border-destructive focus-visible:ring-destructive",
          )}
          onChange={(event) => onChange(event.target.value)}
          onBlur={() => {
            const normalized = normalizeShortcodeInput(value);
            if (normalized !== value) onChange(normalized);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onSubmit?.();
            } else if (event.key === "Escape") {
              event.preventDefault();
              onCancel?.();
            }
          }}
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute right-2.5 font-mono text-xs text-muted-foreground"
        >
          :
        </span>
      </div>
      {errorMessage && (
        <p role="alert" className="text-xs text-destructive">
          {errorMessage}
        </p>
      )}
    </div>
  );
}

export function CopyShortcodeButton({
  shortcode,
  className,
}: {
  shortcode: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const token = `:${shortcode}:`;
  const handleCopy = () => {
    void writeClipboardText(token).then(() => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <SimpleTooltip
      content={copied
        ? t("common.status.copied", { defaultValue: "Copied" })
        : t("emoticons.actions.copyShortcode", { defaultValue: "Copy {{token}}", token })}
    >
      <Button
        type="button"
        variant="ghost"
        size="inline"
        onClick={handleCopy}
        className={cn(
          "group/copy inline-flex max-w-full items-center gap-1 rounded-[calc(var(--radius)-7px)] px-1 py-0.5 font-mono text-xs font-medium text-foreground hover:bg-accent/70",
          className,
        )}
      >
        <span className="truncate">{token}</span>
        {copied ? (
          <Check className="h-3 w-3 shrink-0 text-success" aria-hidden="true" />
        ) : (
          <Copy className="h-3 w-3 shrink-0 text-muted-foreground opacity-0 group-hover/copy:opacity-100" aria-hidden="true" />
        )}
      </Button>
    </SimpleTooltip>
  );
}

interface EmoticonDeleteDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

export function EmoticonDeleteDialog({
  open,
  title,
  description,
  confirmLabel,
  busy = false,
  onOpenChange,
  onConfirm,
}: EmoticonDeleteDialogProps) {
  const { t } = useTranslation();

  return (
    <AlertDialog open={open} onOpenChange={(nextOpen) => { if (!busy) onOpenChange(nextOpen); }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
          >
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function EmoticonPacksEmptyState({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "rounded-xl border border-border/70 bg-card px-5 py-4 text-sm text-muted-foreground",
        className,
      )}
    >
      {children}
    </div>
  );
}
