import { useEffect, useId, useMemo, useState } from "react";
import { Check, Copy, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import * as roomBridge from "@/core/bridge/rooms";
import { useClipboardCopy } from "@/hooks/use-clipboard-copy";
import { cn } from "@/lib/utils";
import {
  SettingsControlRow,
  SettingsPanel,
  SettingsPanelHeading,
} from "@/shared/settings-shell";
import { AliasCreateForm } from "./alias-create-form";
import { AliasDeleteDialog } from "./alias-delete-dialog";
import { AliasListCard } from "./alias-list-card";
import {
  buildRoomAddresses,
  validateRoomAlias,
  type RoomAddressEntry,
} from "./alias-validation";

const CANONICAL_NONE_VALUE = "__none__";
const CANONICAL_CUSTOM_VALUE = "__custom__";

interface AliasManagementCommands {
  addLocalAlias: (clientId: string, roomId: string, alias: string) => Promise<void>;
  removeLocalAlias: (clientId: string, roomId: string, alias: string) => Promise<void>;
  setCanonicalAlias: (
    clientId: string,
    roomId: string,
    canonicalAlias?: string | null,
  ) => Promise<void>;
}

interface RoomAliasManagementProps {
  altAliases: string[];
  canEdit: boolean;
  canonicalAlias: string | null;
  clientId: string;
  commands?: AliasManagementCommands;
  descriptionDefault?: string;
  onChanged: () => Promise<void>;
  permalink: string | null;
  roomId: string;
  scope?: "room" | "space";
  titleDefault?: string;
}

const defaultAliasCommands: AliasManagementCommands = {
  addLocalAlias: roomBridge.addRoomLocalAlias,
  removeLocalAlias: roomBridge.removeRoomLocalAlias,
  setCanonicalAlias: roomBridge.setRoomCanonicalAlias,
};

export function AliasManagement({
  altAliases,
  canEdit,
  canonicalAlias,
  clientId,
  commands = defaultAliasCommands,
  descriptionDefault,
  onChanged,
  permalink,
  roomId,
  scope = "room",
  titleDefault = "Aliases",
}: RoomAliasManagementProps) {
  const { t } = useTranslation();
  const canonicalSelectId = useId();
  const customCanonicalId = useId();
  const customCanonicalDescId = `${customCanonicalId}-description`;
  const permalinkId = useId();
  const scopeKey = `${clientId}:${roomId}`;
  const isSpace = scope === "space";

  const { copiedValue: copiedPermalink, copy: copyPermalink } = useClipboardCopy<string>(permalink);
  const { copiedValue: copiedAlias, copy: copyAlias } = useClipboardCopy<string>(scopeKey);

  const [isAdding, setIsAdding] = useState(false);
  const [newAlias, setNewAlias] = useState("");
  const [setNewAsPrimary, setSetNewAsPrimary] = useState(false);

  const [isCustomCanonical, setIsCustomCanonical] = useState(false);
  const [customCanonicalDraft, setCustomCanonicalDraft] = useState("");

  const [deleteTarget, setDeleteTarget] = useState<RoomAddressEntry | null>(null);
  const [actingAlias, setActingAlias] = useState<string | null>(null);
  const [isSavingCanonical, setIsSavingCanonical] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setIsAdding(false);
    setNewAlias("");
    setSetNewAsPrimary(false);
    setIsCustomCanonical(false);
    setCustomCanonicalDraft("");
    setDeleteTarget(null);
    setError(null);
  }, [clientId, roomId]);

  const addresses = useMemo(
    () => buildRoomAddresses(canonicalAlias, altAliases),
    [altAliases, canonicalAlias],
  );
  const existingLocalAliases = useMemo(() => new Set(altAliases), [altAliases]);

  const newAliasValidation = validateRoomAlias(newAlias, existingLocalAliases);
  const customCanonicalValidation = validateRoomAlias(customCanonicalDraft);
  const trimmedCustomCanonical = customCanonicalDraft.trim();
  const showCustomError = trimmedCustomCanonical.length > 0 && customCanonicalValidation === "invalid";
  const isActing = isSavingCanonical || actingAlias !== null;
  const canSaveCustomCanonical = canEdit
    && !isActing
    && customCanonicalValidation === null
    && trimmedCustomCanonical !== (canonicalAlias ?? "");

  let canonicalSelectValue = CANONICAL_NONE_VALUE;
  if (canEdit && isCustomCanonical) {
    canonicalSelectValue = CANONICAL_CUSTOM_VALUE;
  } else if (canonicalAlias) {
    canonicalSelectValue = canonicalAlias;
  }

  const handleStartAdd = () => {
    setError(null);
    setNewAlias("");
    setSetNewAsPrimary(false);
    setIsAdding(true);
  };

  const handleCancelAdd = () => {
    setIsAdding(false);
    setNewAlias("");
    setSetNewAsPrimary(false);
  };

  const handleAddAlias = async () => {
    const trimmed = newAlias.trim();
    if (validateRoomAlias(trimmed, existingLocalAliases) !== null) return;
    setActingAlias(trimmed);
    setError(null);
    let addedLocal = false;
    let refreshed = false;
    try {
      await commands.addLocalAlias(clientId, roomId, trimmed);
      addedLocal = true;
      if (setNewAsPrimary) {
        await commands.setCanonicalAlias(clientId, roomId, trimmed);
      }
      setNewAlias("");
      setSetNewAsPrimary(false);
      setIsAdding(false);
      refreshed = true;
      await onChanged();
    } catch (e) {
      if (addedLocal && !refreshed) {
        setNewAlias("");
        setSetNewAsPrimary(false);
        setIsAdding(false);
        try {
          await onChanged();
        } catch {
          // Keep the original error message visible.
        }
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActingAlias(null);
    }
  };

  const handleSetCanonical = async (nextCanonical: string | null) => {
    setIsSavingCanonical(true);
    setError(null);
    try {
      await commands.setCanonicalAlias(clientId, roomId, nextCanonical);
      setIsCustomCanonical(false);
      setCustomCanonicalDraft("");
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsSavingCanonical(false);
    }
  };

  const handleCanonicalSelectChange = (value: string) => {
    if (!canEdit || isActing) return;
    if (value === CANONICAL_CUSTOM_VALUE) {
      setIsCustomCanonical(true);
      setCustomCanonicalDraft(canonicalAlias ?? "");
      setError(null);
      return;
    }
    if (value === CANONICAL_NONE_VALUE) {
      setIsCustomCanonical(false);
      setCustomCanonicalDraft("");
      if (canonicalAlias !== null) {
        void handleSetCanonical(null);
      }
      return;
    }
    setIsCustomCanonical(false);
    setCustomCanonicalDraft("");
    if (value !== canonicalAlias) {
      void handleSetCanonical(value);
    }
  };

  const handleCancelCustomCanonical = () => {
    setIsCustomCanonical(false);
    setCustomCanonicalDraft("");
    setError(null);
  };

  const handleSaveCustomCanonical = async () => {
    if (!canSaveCustomCanonical) return;
    await handleSetCanonical(trimmedCustomCanonical);
  };

  const handleTogglePrimary = (entry: RoomAddressEntry) => {
    if (!canEdit || isActing) return;
    void handleSetCanonical(entry.isCanonical ? null : entry.alias);
  };

  const handleRemoveAlias = async (alias: string) => {
    setActingAlias(alias);
    setError(null);
    try {
      await commands.removeLocalAlias(clientId, roomId, alias);
      setDeleteTarget(null);
      await onChanged();
    } catch (e) {
      setDeleteTarget(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActingAlias(null);
    }
  };

  let panelDescription: string;
  if (descriptionDefault !== undefined) {
    panelDescription = descriptionDefault;
  } else if (isSpace) {
    panelDescription = t("spaceSettings.aliases.description", {
      defaultValue: "Manage space addresses used for sharing and discovery.",
    });
  } else {
    panelDescription = t("roomSettings.aliases.description", {
      defaultValue: "Manage room addresses used for sharing and discovery.",
    });
  }

  const canonicalDescription = isSpace
    ? t("spaceSettings.aliases.canonicalDescription", {
      defaultValue: "The canonical alias must already exist before it can become the main space address.",
    })
    : t("roomSettings.aliases.canonicalDescription", {
      defaultValue: "The canonical alias must already exist before it can become the main room address.",
    });

  const permalinkDescription = isSpace
    ? t("spaceSettings.aliases.permalinkDescription", {
      defaultValue: "Shareable matrix.to link for this space.",
    })
    : t("roomSettings.aliases.permalinkDescription", {
      defaultValue: "Shareable matrix.to link for this room.",
    });

  return (
    <SettingsPanel
      heading={(
        <SettingsPanelHeading
          title={t("roomSettings.aliases.title", { defaultValue: titleDefault })}
          description={panelDescription}
        />
      )}
    >
      {error && (
        <div
          role="alert"
          className="break-words rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive"
        >
          {error}
        </div>
      )}

      {canEdit && !isAdding && (
        <Button type="button" onClick={handleStartAdd} disabled={isActing}>
          <Plus className="h-4 w-4" />
          {t("roomSettings.aliases.addAlias", { defaultValue: "Add Alias" })}
        </Button>
      )}

      {canEdit && isAdding && (
        <AliasCreateForm
          scope={scope}
          value={newAlias}
          validationError={newAliasValidation}
          setAsPrimary={setNewAsPrimary}
          busy={isActing}
          onValueChange={setNewAlias}
          onSetAsPrimaryChange={setSetNewAsPrimary}
          onSubmit={() => {
            void handleAddAlias();
          }}
          onCancel={handleCancelAdd}
        />
      )}

      <AliasListCard
        addresses={addresses}
        canEdit={canEdit}
        copiedAlias={copiedAlias}
        isActing={isActing}
        isAdding={canEdit && isAdding}
        resetKey={scopeKey}
        onCopyAlias={(alias) => {
          void copyAlias(alias, alias);
        }}
        onRequestDelete={setDeleteTarget}
        onTogglePrimary={handleTogglePrimary}
      />

      <div className="space-y-1">
        <div>
          <SettingsControlRow
            htmlFor={canonicalSelectId}
            title={t("roomSettings.aliases.canonicalAlias", { defaultValue: "Canonical alias" })}
            description={canonicalDescription}
          >
            <Select
              value={canonicalSelectValue}
              disabled={!canEdit || isActing}
              onValueChange={handleCanonicalSelectChange}
            >
              <SelectTrigger
                id={canonicalSelectId}
                aria-describedby={`${canonicalSelectId}-description`}
                className="w-full min-w-0"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={CANONICAL_NONE_VALUE}>
                  {t("common.status.none", { defaultValue: "None" })}
                </SelectItem>
                {addresses.map((entry) => (
                  <SelectItem key={entry.alias} value={entry.alias}>
                    <span className="truncate font-mono">{entry.alias}</span>
                  </SelectItem>
                ))}
                {canEdit && (
                  <SelectItem value={CANONICAL_CUSTOM_VALUE}>
                    {t("roomSettings.aliases.customOption", { defaultValue: "Custom address…" })}
                  </SelectItem>
                )}
              </SelectContent>
            </Select>
          </SettingsControlRow>

          {canEdit && isCustomCanonical && (
            <div className="mb-3 space-y-3 rounded-xl border border-border/70 bg-card p-4">
              <div className="space-y-2">
                <label
                  htmlFor={customCanonicalId}
                  className="block text-sm font-medium text-foreground"
                >
                  {t("roomSettings.aliases.customAliasLabel", {
                    defaultValue: "Custom canonical alias",
                  })}
                </label>
                <div className="flex flex-col gap-2 sm:flex-row">
                  <Input
                    id={customCanonicalId}
                    autoFocus
                    value={customCanonicalDraft}
                    disabled={isActing}
                    placeholder="#room:example.org"
                    aria-invalid={showCustomError || undefined}
                    aria-describedby={customCanonicalDescId}
                    className={cn(
                      "min-w-0 flex-1 font-mono text-sm",
                      showCustomError && "border-destructive focus-visible:ring-destructive",
                    )}
                    onChange={(event) => setCustomCanonicalDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && canSaveCustomCanonical) {
                        event.preventDefault();
                        void handleSaveCustomCanonical();
                      } else if (event.key === "Escape" && !isActing) {
                        event.preventDefault();
                        handleCancelCustomCanonical();
                      }
                    }}
                  />
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <Button
                      type="button"
                      disabled={!canSaveCustomCanonical}
                      onClick={() => void handleSaveCustomCanonical()}
                    >
                      <Check className="h-4 w-4" />
                      {isSavingCanonical
                        ? t("common.status.saving", { defaultValue: "Saving…" })
                        : t("common.actions.save", { defaultValue: "Save" })}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={isActing}
                      onClick={handleCancelCustomCanonical}
                    >
                      {t("common.actions.cancel", { defaultValue: "Cancel" })}
                    </Button>
                  </div>
                </div>
                {showCustomError ? (
                  <p id={customCanonicalDescId} role="alert" className="text-xs text-destructive">
                    {t("roomSettings.aliases.validation.invalid", {
                      defaultValue: "Enter a valid alias like #name:server.org.",
                    })}
                  </p>
                ) : (
                  <p id={customCanonicalDescId} className="text-xs text-muted-foreground">
                    {t("roomSettings.aliases.formatHint", {
                      defaultValue: "Format: #name:server.org",
                    })}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        {permalink && (
          <SettingsControlRow
            htmlFor={permalinkId}
            title={t("roomSettings.aliases.permalinkLabel", { defaultValue: "Permalink" })}
            description={permalinkDescription}
          >
            <div className="flex items-center gap-2">
              <Input
                id={permalinkId}
                aria-describedby={`${permalinkId}-description`}
                className="min-w-0 flex-1"
                readOnly
                value={permalink}
              />
              <Button
                type="button"
                variant="outline"
                className="shrink-0"
                onClick={() => void copyPermalink(permalink, permalink)}
              >
                {copiedPermalink ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                <span aria-live="polite">
                  {copiedPermalink
                    ? t("common.status.copied", { defaultValue: "Copied" })
                    : t("roomSettings.aliases.copyLink", { defaultValue: "Copy link" })}
                </span>
              </Button>
            </div>
          </SettingsControlRow>
        )}
      </div>

      <AliasDeleteDialog
        alias={deleteTarget?.alias ?? null}
        isCanonical={deleteTarget?.isCanonical ?? false}
        busy={deleteTarget !== null && actingAlias === deleteTarget.alias}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        onConfirm={() => {
          if (deleteTarget) {
            void handleRemoveAlias(deleteTarget.alias);
          }
        }}
      />
    </SettingsPanel>
  );
}
