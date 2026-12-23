import { useId } from "react";
import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { RoomAliasValidationError } from "./alias-validation";

interface AliasCreateFormProps {
  scope?: "room" | "space";
  value: string;
  validationError: RoomAliasValidationError;
  setAsPrimary: boolean;
  busy: boolean;
  onValueChange: (value: string) => void;
  onSetAsPrimaryChange: (checked: boolean) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export function AliasCreateForm({
  scope = "room",
  value,
  validationError,
  setAsPrimary,
  busy,
  onValueChange,
  onSetAsPrimaryChange,
  onSubmit,
  onCancel,
}: AliasCreateFormProps) {
  const { t } = useTranslation();
  const fieldId = useId();
  const aliasInputId = `${fieldId}-alias`;
  const aliasDescId = `${fieldId}-alias-description`;
  const setPrimaryId = `${fieldId}-set-primary`;
  const setPrimaryDescId = `${fieldId}-set-primary-description`;

  const hasTyped = value.trim().length > 0;
  const showError = hasTyped && (validationError === "invalid" || validationError === "duplicate");
  const canSubmit = !busy && validationError === null;
  const isSpace = scope === "space";

  let errorMessage: string | null = null;
  if (showError && validationError === "duplicate") {
    errorMessage = isSpace
      ? t("spaceSettings.aliases.validation.duplicate", {
        defaultValue: "That alias is already published for this space.",
      })
      : t("roomSettings.aliases.validation.duplicate", {
        defaultValue: "That alias is already published for this room.",
      });
  } else if (showError && validationError === "invalid") {
    errorMessage = t("roomSettings.aliases.validation.invalid", {
      defaultValue: "Enter a valid alias like #name:server.org.",
    });
  }

  return (
    <div className="space-y-4 rounded-xl border border-border/70 bg-card p-5">
      <div className="space-y-2">
        <label htmlFor={aliasInputId} className="block text-sm font-medium text-foreground">
          {isSpace
            ? t("spaceSettings.aliases.aliasLabel", { defaultValue: "Space alias" })
            : t("roomSettings.aliases.roomAliasLabel", { defaultValue: "Room alias" })}
        </label>
        <Input
          id={aliasInputId}
          autoFocus
          value={value}
          disabled={busy}
          placeholder="#room:example.org"
          aria-invalid={showError || undefined}
          aria-describedby={aliasDescId}
          className={cn(
            "font-mono text-sm",
            showError && "border-destructive focus-visible:ring-destructive",
          )}
          onChange={(event) => onValueChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && canSubmit) {
              event.preventDefault();
              onSubmit();
            } else if (event.key === "Escape" && !busy) {
              event.preventDefault();
              onCancel();
            }
          }}
        />
        {errorMessage ? (
          <p id={aliasDescId} role="alert" className="text-xs text-destructive">
            {errorMessage}
          </p>
        ) : (
          <p id={aliasDescId} className="text-xs text-muted-foreground">
            {t("roomSettings.aliases.formatHint", { defaultValue: "Format: #name:server.org" })}
          </p>
        )}
      </div>

      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <label htmlFor={setPrimaryId} className="block text-sm font-medium text-foreground">
            {t("roomSettings.aliases.setAsPrimaryLabel", {
              defaultValue: "Set as primary address",
            })}
          </label>
          <p id={setPrimaryDescId} className="text-xs text-muted-foreground">
            {isSpace
              ? t("spaceSettings.aliases.setAsPrimaryDescription", {
                defaultValue: "Make this the main address shown for the space after adding it.",
              })
              : t("roomSettings.aliases.setAsPrimaryDescription", {
                defaultValue: "Make this the main address shown for the room after adding it.",
              })}
          </p>
        </div>
        <Switch
          id={setPrimaryId}
          checked={setAsPrimary}
          disabled={busy}
          aria-describedby={setPrimaryDescId}
          className="mt-0.5"
          onCheckedChange={onSetAsPrimaryChange}
        />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={onSubmit} disabled={!canSubmit}>
          <Plus className="h-4 w-4" />
          {busy
            ? t("roomSettings.aliases.adding", { defaultValue: "Adding…" })
            : t("roomSettings.aliases.addAlias", { defaultValue: "Add Alias" })}
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          {t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
      </div>
    </div>
  );
}
