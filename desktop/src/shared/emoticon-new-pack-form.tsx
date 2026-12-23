import { useId } from "react";
import { Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EmoticonImageDropzone } from "@/shared/emoticon-pack-controls";
import { PACK_USAGE_OPTIONS, usageLabel, type PackUsageOption } from "@/shared/emoticons";

export interface EmoticonNewPackFormProps {
  name: string;
  usage: PackUsageOption;
  file: File | null;
  busy: boolean;
  packNameLabel?: string;
  packNamePlaceholder?: string;
  usageFieldLabel?: string;
  packIconLabel?: string;
  createLabel?: string;
  creatingLabel?: string;
  cancelLabel?: string;
  onNameChange: (value: string) => void;
  onUsageChange: (value: PackUsageOption) => void;
  onFileChange: (value: File | null) => void;
  onError?: (message: string | null) => void;
  onCreate: () => void;
  onCancel: () => void;
}

export function EmoticonNewPackForm({
  name,
  usage,
  file,
  busy,
  packNameLabel,
  packNamePlaceholder,
  usageFieldLabel,
  packIconLabel,
  createLabel,
  creatingLabel,
  cancelLabel,
  onNameChange,
  onUsageChange,
  onFileChange,
  onError,
  onCreate,
  onCancel,
}: EmoticonNewPackFormProps) {
  const { t } = useTranslation();
  const fieldId = useId();
  const packNameId = `${fieldId}-pack-name`;
  const packUsageId = `${fieldId}-pack-usage`;
  const canCreate = !busy && name.trim().length > 0;

  return (
    <div className="space-y-4 rounded-xl border border-border/70 bg-card p-5">
      <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_180px]">
        <div className="space-y-2">
          <label htmlFor={packNameId} className="block text-sm font-medium text-foreground">
            {packNameLabel ?? t("emoticons.fields.packName", { defaultValue: "Pack name" })}
          </label>
          <Input
            id={packNameId}
            autoFocus
            value={name}
            disabled={busy}
            onChange={(event) => onNameChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canCreate) {
                event.preventDefault();
                onCreate();
              } else if (event.key === "Escape" && !busy) {
                event.preventDefault();
                onCancel();
              }
            }}
            placeholder={packNamePlaceholder ?? t("emoticons.fields.packName", { defaultValue: "Pack name" })}
          />
        </div>
        <div className="space-y-2">
          <label htmlFor={packUsageId} className="block text-sm font-medium text-foreground">
            {usageFieldLabel ?? t("emoticons.fields.usage", { defaultValue: "Use items as" })}
          </label>
          <Select value={usage} disabled={busy} onValueChange={(value) => onUsageChange(value as PackUsageOption)}>
            <SelectTrigger id={packUsageId} className="w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PACK_USAGE_OPTIONS.map((option) => (
                <SelectItem key={option} value={option}>{usageLabel(option)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <EmoticonImageDropzone
        file={file}
        disabled={busy}
        label={packIconLabel ?? t("emoticons.upload.packIconOptional", { defaultValue: "Pack icon (optional)" })}
        onFileChange={onFileChange}
        onError={onError}
      />

      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={onCreate} disabled={!canCreate}>
          <Save className="h-4 w-4" />
          {busy
            ? (creatingLabel ?? t("common.status.creating", { defaultValue: "Creating..." }))
            : (createLabel ?? t("common.actions.create", { defaultValue: "Create" }))}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          {cancelLabel ?? t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
      </div>
    </div>
  );
}
