import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { discardUploadGrant } from "@/core/platform/upload-files";
import type { EmoticonUsage } from "@/core/types";
import {
  CopyShortcodeButton,
  EmoticonDeleteDialog,
  EmoticonImageDropzone,
  ShortcodeInput,
} from "@/shared/emoticon-pack-controls";
import {
  normalizeShortcodeInput,
  notifyEmoticonPacksChanged,
  usageLabel,
  validateShortcode,
} from "@/shared/emoticons";

export interface EmoticonItemCardProps {
  packStateKey: string;
  packName: string;
  shortcode: string;
  displayName: string | null;
  usage: EmoticonUsage;
  usageTitle?: string;
  imageSrc?: string | null;
  existingShortcodes: ReadonlySet<string>;
  editable?: boolean;
  busyKey: string | null;
  setBusyKey: (value: string | null) => void;
  onChanged: () => Promise<void>;
  onError: (value: string | null) => void;
  onUpdate: (input: {
    nextShortcode: string;
    file?: File | null;
  }) => Promise<void>;
  onDelete: () => Promise<void>;
  renderImage?: ReactNode;
  metaBadge?: ReactNode;
  footer?: ReactNode;
}

export function EmoticonItemCard({
  packStateKey,
  packName,
  shortcode,
  displayName,
  usage,
  usageTitle,
  imageSrc,
  existingShortcodes,
  editable = true,
  busyKey,
  setBusyKey,
  onChanged,
  onError,
  onUpdate,
  onDelete,
  renderImage,
  metaBadge,
  footer,
}: EmoticonItemCardProps) {
  const { t } = useTranslation();
  const [isEditing, setIsEditing] = useState(false);
  const [draftShortcode, setDraftShortcode] = useState(shortcode);
  const [draftFile, setDraftFile] = useState<File | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const draftFileRef = useRef<File | null>(null);
  draftFileRef.current = draftFile;

  useEffect(() => () => {
    if (draftFileRef.current) discardUploadGrant(draftFileRef.current);
  }, []);

  const validation = validateShortcode(draftShortcode, existingShortcodes, shortcode);
  const isBusy = busyKey !== null;
  const isSaving = busyKey === `emoji:${packStateKey}:${shortcode}`;
  const isDeleting = busyKey === `emoji-delete:${packStateKey}:${shortcode}`;

  const startEdit = () => {
    if (draftFile) discardUploadGrant(draftFile);
    setDraftShortcode(shortcode);
    setDraftFile(null);
    setIsEditing(true);
  };

  const cancelEdit = () => {
    if (draftFile) discardUploadGrant(draftFile);
    setDraftShortcode(shortcode);
    setDraftFile(null);
    setIsEditing(false);
  };

  const handleSave = async () => {
    if (validation !== null) return;
    const nextShortcode = normalizeShortcodeInput(draftShortcode);
    setBusyKey(`emoji:${packStateKey}:${shortcode}`);
    onError(null);
    try {
      await onUpdate({
        nextShortcode,
        file: draftFile,
      });
      setDraftFile(null);
      setIsEditing(false);
      notifyEmoticonPacksChanged();
      await onChanged();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDelete = async () => {
    setBusyKey(`emoji-delete:${packStateKey}:${shortcode}`);
    onError(null);
    try {
      await onDelete();
      setConfirmDelete(false);
      notifyEmoticonPacksChanged();
      await onChanged();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  };

  const defaultImage = imageSrc ? (
    <img src={imageSrc} alt={displayName ?? shortcode} className="h-full w-full object-contain p-1" />
  ) : null;

  return (
    <div className="rounded-xl border border-border/60 bg-background/70 p-3">
      <div className="flex items-center gap-3">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border/50 bg-muted/40">
          {renderImage ?? defaultImage}
        </div>
        <div className="min-w-0 flex-1">
          <CopyShortcodeButton shortcode={shortcode} />
          {displayName && displayName !== shortcode ? (
            <div className="truncate px-1 text-xs text-muted-foreground">{displayName}</div>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5 px-1">
            <span className="truncate text-xs text-muted-foreground" title={usageTitle}>
              {usageLabel(usage)}
            </span>
            {metaBadge}
          </div>
        </div>
        {editable && !isEditing && (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={isBusy}
              aria-label={t("emoticons.actions.editEmojiNamed", {
                defaultValue: "Edit :{{shortcode}}:",
                shortcode,
              })}
              onClick={startEdit}
            >
              <Pencil className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              variant="destructive-ghost"
              size="icon-sm"
              disabled={isBusy}
              aria-label={t("emoticons.actions.deleteEmojiNamed", {
                defaultValue: "Delete :{{shortcode}}:",
                shortcode,
              })}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}
      </div>

      {editable && isEditing && (
        <div className="mt-3 space-y-2.5 border-t border-border/60 pt-3">
          <ShortcodeInput
            autoFocus
            value={draftShortcode}
            error={validation}
            disabled={isSaving}
            onChange={setDraftShortcode}
            onSubmit={() => { void handleSave(); }}
            onCancel={cancelEdit}
          />
          <EmoticonImageDropzone
            file={draftFile}
            currentImageUrl={imageSrc}
            currentImageAlt={shortcode}
            disabled={isSaving}
            compact
            label={t("emoticons.upload.replaceImage", { defaultValue: "Replace image (optional)" })}
            onFileChange={setDraftFile}
            onError={onError}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => { void handleSave(); }}
              disabled={isSaving || validation !== null}
            >
              {isSaving
                ? t("common.status.savingEllipsis", { defaultValue: "Saving..." })
                : t("common.actions.save", { defaultValue: "Save" })}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={isSaving} onClick={cancelEdit}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </div>
        </div>
      )}

      {footer}

      <EmoticonDeleteDialog
        open={confirmDelete}
        busy={isDeleting}
        title={t("emoticons.dialogs.deleteEmoji.title", {
          defaultValue: "Delete :{{shortcode}}:?",
          shortcode,
        })}
        description={t("emoticons.dialogs.deleteEmoji.description", {
          defaultValue: "This removes :{{shortcode}}: from “{{pack}}”.",
          shortcode,
          pack: packName,
        })}
        confirmLabel={isDeleting
          ? t("common.status.deleting", { defaultValue: "Deleting…" })
          : t("common.actions.delete", { defaultValue: "Delete" })}
        onOpenChange={setConfirmDelete}
        onConfirm={() => { void handleDelete(); }}
      />
    </div>
  );
}
