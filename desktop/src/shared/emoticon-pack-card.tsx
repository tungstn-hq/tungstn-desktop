import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Pencil, Plus, Save, Search, Smile, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { discardUploadGrant } from "@/core/platform/upload-files";
import { EmoticonUsage, type Emoticon, type EmoticonPack } from "@/core/types";
import { EmoticonBatchAddPanel } from "@/shared/emoticon-batch-add-panel";
import {
  EmoticonDeleteDialog,
  EmoticonImageDropzone,
} from "@/shared/emoticon-pack-controls";
import {
  notifyEmoticonPacksChanged,
  PACK_USAGE_OPTIONS,
  usageLabel,
  type PackUsageOption,
} from "@/shared/emoticons";

export interface EmoticonPackCardProps {
  pack: EmoticonPack;
  avatarSrc?: string | null;
  editable?: boolean;
  busyKey: string | null;
  setBusyKey: (value: string | null) => void;
  onChanged: () => Promise<void>;
  onError: (value: string | null) => void;
  onUpdatePack: (input: {
    name: string;
    usage: PackUsageOption;
    file?: File | null;
  }) => Promise<void>;
  onDeletePack: () => Promise<void>;
  onUploadItem: (shortcode: string, file: File) => Promise<void>;
  extraHeaderActions?: ReactNode;
  addEmojiLabel?: string;
  editPackLabel: string;
  savePackLabel: string;
  renderItem: (emoticon: Emoticon, context: { existingShortcodes: ReadonlySet<string> }) => ReactNode;
}

const FILTER_THRESHOLD = 8;

export function EmoticonPackCard({
  pack,
  avatarSrc,
  editable = true,
  busyKey,
  setBusyKey,
  onChanged,
  onError,
  onUpdatePack,
  onDeletePack,
  onUploadItem,
  extraHeaderActions,
  addEmojiLabel,
  editPackLabel,
  savePackLabel,
  renderItem,
}: EmoticonPackCardProps) {
  const { t } = useTranslation();
  const editFieldId = useId();
  const editPackNameId = `${editFieldId}-pack-name`;
  const editPackUsageId = `${editFieldId}-pack-usage`;
  const [isEditingPack, setIsEditingPack] = useState(false);
  const [packName, setPackName] = useState(pack.name);
  const [packUsage, setPackUsage] = useState<PackUsageOption>(
    pack.usage === EmoticonUsage.Inherit ? EmoticonUsage.All : pack.usage,
  );
  const [packFile, setPackFile] = useState<File | null>(null);
  const [isAddingEmoji, setIsAddingEmoji] = useState(false);
  const [confirmDeletePack, setConfirmDeletePack] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const packFileRef = useRef<File | null>(null);
  packFileRef.current = packFile;

  useEffect(() => () => {
    if (packFileRef.current) discardUploadGrant(packFileRef.current);
  }, []);

  const sortedEmoticons = useMemo(
    () => [...pack.emoticons].sort((a, b) => a.shortcode.localeCompare(b.shortcode)),
    [pack.emoticons],
  );
  const existingShortcodes = useMemo(
    () => new Set(pack.emoticons.map((item) => item.shortcode)),
    [pack.emoticons],
  );
  const showFilter = pack.emoticons.length > FILTER_THRESHOLD;
  const filteredEmoticons = useMemo(() => {
    const query = showFilter ? filterQuery.trim().toLowerCase() : "";
    if (!query) return sortedEmoticons;
    return sortedEmoticons.filter((item) =>
      item.shortcode.toLowerCase().includes(query)
      || (item.display_name?.toLowerCase().includes(query) ?? false),
    );
  }, [filterQuery, showFilter, sortedEmoticons]);

  const packBusy = busyKey !== null;
  const isSavingPack = busyKey === `pack:${pack.state_key}`;
  const isDeletingPack = busyKey === `delete-pack:${pack.state_key}`;
  const resolvedAddEmojiLabel = addEmojiLabel ?? t("emoticons.batch.addOne", { defaultValue: "Add Emoji" });

  const closeEditPack = () => {
    if (packFile) discardUploadGrant(packFile);
    setPackFile(null);
    setIsEditingPack(false);
  };

  const toggleEditPack = () => {
    if (isEditingPack) {
      closeEditPack();
      return;
    }
    if (packFile) discardUploadGrant(packFile);
    setPackName(pack.name);
    setPackUsage(pack.usage === EmoticonUsage.Inherit ? EmoticonUsage.All : pack.usage);
    setPackFile(null);
    setIsEditingPack(true);
  };

  const handleSavePack = async () => {
    const trimmedName = packName.trim();
    if (!trimmedName) return;
    setBusyKey(`pack:${pack.state_key}`);
    onError(null);
    try {
      await onUpdatePack({
        name: trimmedName,
        usage: packUsage,
        file: packFile,
      });
      setIsEditingPack(false);
      setPackFile(null);
      notifyEmoticonPacksChanged();
      await onChanged();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeletePack = async () => {
    setBusyKey(`delete-pack:${pack.state_key}`);
    onError(null);
    try {
      await onDeletePack();
      setConfirmDeletePack(false);
      notifyEmoticonPacksChanged();
      await onChanged();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-4 rounded-xl border border-border/70 bg-card p-5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-52 items-center gap-3">
          {avatarSrc ? (
            <img
              src={avatarSrc}
              alt={pack.name}
              className="h-11 w-11 shrink-0 rounded-xl border border-border/60 bg-muted/40 object-contain p-0.5"
            />
          ) : (
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-border/60 bg-accent text-sm font-semibold text-foreground">
              {pack.name.slice(0, 1).toUpperCase()}
            </div>
          )}
          <div className="min-w-0 space-y-1">
            <div className="truncate text-sm font-medium text-foreground">{pack.name}</div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary" className="text-xs font-normal">
                {t("emoticons.pack.itemCount", {
                  defaultValue_one: "{{count}} emoji",
                  defaultValue: "{{count}} emoji",
                  count: pack.emoticons.length,
                })}
              </Badge>
              <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
                {usageLabel(pack.usage)}
              </Badge>
            </div>
          </div>
        </div>
        {(extraHeaderActions || editable) && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {extraHeaderActions}
            {editable && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={packBusy}
                  onClick={() => setIsAddingEmoji((value) => !value)}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {resolvedAddEmojiLabel}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={packBusy}
                  onClick={toggleEditPack}
                >
                  <Pencil className="h-3.5 w-3.5" />
                  {isEditingPack
                    ? t("common.actions.close", { defaultValue: "Close" })
                    : editPackLabel}
                </Button>
                <Button
                  type="button"
                  variant="destructive-outline"
                  size="sm"
                  onClick={() => setConfirmDeletePack(true)}
                  disabled={packBusy}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {t("common.actions.delete", { defaultValue: "Delete" })}
                </Button>
              </>
            )}
          </div>
        )}
      </div>

      {editable && isEditingPack && (
        <div className="space-y-3 rounded-lg border border-border/70 bg-background/40 p-4">
          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_180px]">
            <div className="space-y-2">
              <label htmlFor={editPackNameId} className="block text-sm font-medium text-foreground">
                {t("emoticons.fields.packName", { defaultValue: "Pack name" })}
              </label>
              <Input
                id={editPackNameId}
                value={packName}
                disabled={isSavingPack}
                onChange={(event) => setPackName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && packName.trim() && !isSavingPack) {
                    event.preventDefault();
                    void handleSavePack();
                  } else if (event.key === "Escape" && !isSavingPack) {
                    event.preventDefault();
                    closeEditPack();
                  }
                }}
              />
            </div>
            <div className="space-y-2">
              <label htmlFor={editPackUsageId} className="block text-sm font-medium text-foreground">
                {t("emoticons.fields.usage", { defaultValue: "Use items as" })}
              </label>
              <Select
                value={packUsage}
                disabled={isSavingPack}
                onValueChange={(value) => setPackUsage(value as PackUsageOption)}
              >
                <SelectTrigger id={editPackUsageId} className="w-full min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {PACK_USAGE_OPTIONS.map((usage) => (
                    <SelectItem key={usage} value={usage}>{usageLabel(usage)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <EmoticonImageDropzone
            file={packFile}
            currentImageUrl={avatarSrc}
            currentImageAlt={pack.name}
            disabled={isSavingPack}
            compact
            label={t("emoticons.upload.replacePackIcon", { defaultValue: "Pack icon" })}
            onFileChange={setPackFile}
            onError={onError}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => { void handleSavePack(); }}
              disabled={isSavingPack || !packName.trim()}
            >
              <Save className="h-3.5 w-3.5" />
              {isSavingPack
                ? t("common.status.savingEllipsis", { defaultValue: "Saving..." })
                : savePackLabel}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isSavingPack}
              onClick={closeEditPack}
            >
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
          </div>
        </div>
      )}

      {editable && isAddingEmoji && (
        <EmoticonBatchAddPanel
          packUsage={pack.usage}
          existingShortcodes={existingShortcodes}
          disabled={packBusy}
          onUploadItem={onUploadItem}
          onComplete={async () => {
            notifyEmoticonPacksChanged();
            await onChanged();
          }}
          onCancel={() => setIsAddingEmoji(false)}
          onError={onError}
        />
      )}

      {showFilter && (
        <div className="relative max-w-xs">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            aria-label={t("emoticons.pack.filterLabel", { defaultValue: "Filter shortcodes" })}
            placeholder={t("emoticons.pack.filterPlaceholder", { defaultValue: "Filter shortcodes…" })}
            className="h-8 pl-8 text-xs"
          />
        </div>
      )}

      {sortedEmoticons.length === 0 && !isAddingEmoji ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/40 px-4 py-3">
          <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
            <Smile className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {t("emoticons.pack.empty", { defaultValue: "No emoji in this pack yet." })}
            </span>
          </div>
          {editable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={packBusy}
              onClick={() => setIsAddingEmoji(true)}
            >
              <Plus className="h-3.5 w-3.5" />
              {resolvedAddEmojiLabel}
            </Button>
          )}
        </div>
      ) : null}

      {sortedEmoticons.length > 0 && filteredEmoticons.length === 0 ? (
        <p className="py-2 text-xs text-muted-foreground">
          {t("emoticons.pack.noMatches", { defaultValue: "No emoji match that filter." })}
        </p>
      ) : null}

      {filteredEmoticons.length > 0 && (
        <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
          {filteredEmoticons.map((emoticon) => renderItem(emoticon, { existingShortcodes }))}
        </div>
      )}

      <EmoticonDeleteDialog
        open={confirmDeletePack}
        busy={isDeletingPack}
        title={t("emoticons.dialogs.deletePack.title", {
          defaultValue: "Delete “{{name}}”?",
          name: pack.name,
        })}
        description={t("emoticons.dialogs.deletePack.description", {
          defaultValue_one: "This will permanently remove this pack and its {{count}} emoji.",
          defaultValue: "This will permanently remove this pack and its {{count}} emoji.",
          count: pack.emoticons.length,
        })}
        confirmLabel={isDeletingPack
          ? t("common.status.deleting", { defaultValue: "Deleting…" })
          : t("emoticons.dialogs.deletePack.confirm", { defaultValue: "Delete Pack" })}
        onOpenChange={setConfirmDeletePack}
        onConfirm={() => { void handleDeletePack(); }}
      />
    </div>
  );
}
