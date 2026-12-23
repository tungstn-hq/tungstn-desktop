import { useEffect, useId, useState } from "react";
import { AlertTriangle, Check, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import * as spaceBridge from "@/core/bridge/spaces";
import type {
  RoomDirectoryVisibility,
  SpaceGuestAccess,
  SpaceHistoryVisibility,
  SpaceJoinRule,
  SpaceSettingsState,
  SpaceSummary,
} from "@/core/types";
import { AliasManagement } from "@/shared/aliases/alias-management";
import { SettingsControlRow, SettingsToggleRow } from "@/shared/settings-shell";
import { useSpaceStore } from "@/stores/space-store";
import {
  defaultSpacePermissions,
  historyVisibilityLabel,
  joinRuleLabel,
} from "../../model/space-settings";
import { ErrorNotice, LoadingNotice } from "./space-settings-shared";

const joinRuleOptions: SpaceJoinRule[] = [
  "Invite",
  "Knock",
  "Public",
  "Private",
  "Restricted",
  "KnockRestricted",
  "Custom",
];

const unsupportedJoinRuleOptions = new Set<SpaceJoinRule>([
  "Restricted",
  "KnockRestricted",
  "Custom",
]);
const historyVisibilityOptions: SpaceHistoryVisibility[] = [
  "WorldReadable",
  "Shared",
  "Invited",
  "Joined",
  "Custom",
];

function ProtocolValue({ label }: { label: string }) {
  return <span className="block text-xs text-muted-foreground">{label}</span>;
}

function WarningNotice({ message }: { message: string }) {
  return (
    <div className="flex items-start gap-3 rounded-xl border border-warning/25 bg-warning/10 px-4 py-3 text-sm">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
      <div className="text-muted-foreground">{message}</div>
    </div>
  );
}

export function SpaceVisibilitySettings({
  space,
  settings,
  onReloadSettings,
}: {
  space: SpaceSummary;
  settings: SpaceSettingsState | null;
  onReloadSettings: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const joinRuleId = useId();
  const historyVisibilityId = useId();
  const [joinRule, setJoinRule] = useState<SpaceJoinRule>("Invite");
  const [guestAccess, setGuestAccess] = useState<SpaceGuestAccess>("Forbidden");
  const [historyVisibility, setHistoryVisibility] = useState<SpaceHistoryVisibility>("Shared");
  const [directoryVisibility, setDirectoryVisibility] =
    useState<RoomDirectoryVisibility>("Private");
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetchSpaces = useSpaceStore((s) => s.fetchSpaces);
  const permissions = settings?.permissions ?? defaultSpacePermissions;

  useEffect(() => {
    if (!settings) return;
    setJoinRule(settings.join_rule);
    setGuestAccess(settings.guest_access);
    setHistoryVisibility(settings.history_visibility);
    setDirectoryVisibility(settings.directory_visibility);
  }, [settings]);

  if (!settings) {
    return <LoadingNotice />;
  }

  const canChangeVisibility = permissions.can_change_visibility;
  const canEditJoinRule =
    canChangeVisibility && !unsupportedJoinRuleOptions.has(settings.join_rule);
  const canEditGuestAccess = canChangeVisibility && settings.guest_access !== "Custom";
  const canEditHistoryVisibility =
    canChangeVisibility && settings.history_visibility !== "Custom";
  const canEditDirectoryVisibility =
    settings.directory_visibility_supported && settings.can_change_directory_visibility;

  const joinRuleDirty = joinRule !== settings.join_rule;
  const guestAccessDirty = guestAccess !== settings.guest_access;
  const historyVisibilityDirty = historyVisibility !== settings.history_visibility;
  const directoryVisibilityDirty = directoryVisibility !== settings.directory_visibility;
  const isDirty =
    joinRuleDirty || guestAccessDirty || historyVisibilityDirty || directoryVisibilityDirty;
  const canSave =
    (joinRuleDirty && canEditJoinRule)
    || (guestAccessDirty && canEditGuestAccess)
    || (historyVisibilityDirty && canEditHistoryVisibility)
    || (directoryVisibilityDirty && canEditDirectoryVisibility);

  const warnings: string[] = [];
  if (joinRule === "Public" && historyVisibility === "WorldReadable") {
    warnings.push(
      t("spaceSettings.visibility.warnings.publicWorldReadable", {
        defaultValue: "Anyone who can find this space will be able to read its history.",
      }),
    );
  }
  if (joinRule === "Public" && !settings.canonical_alias) {
    warnings.push(
      t("spaceSettings.visibility.warnings.publicWithoutAlias", {
        defaultValue: "Public spaces are easier to share and discover when a canonical alias is set.",
      }),
    );
  }

  const handleSave = async () => {
    setIsSaving(true);
    setError(null);
    try {
      if (joinRuleDirty && canEditJoinRule) {
        await spaceBridge.setSpaceJoinRule(space.client_id, space.space_id, joinRule);
      }
      if (guestAccessDirty && canEditGuestAccess) {
        await spaceBridge.setSpaceGuestAccess(space.client_id, space.space_id, guestAccess);
      }
      if (historyVisibilityDirty && canEditHistoryVisibility) {
        await spaceBridge.setSpaceHistoryVisibility(
          space.client_id,
          space.space_id,
          historyVisibility,
        );
      }
      if (directoryVisibilityDirty && canEditDirectoryVisibility) {
        await spaceBridge.setSpaceDirectoryVisibility(
          space.client_id,
          space.space_id,
          directoryVisibility,
        );
      }
      await fetchSpaces(space.client_id);
      await onReloadSettings();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    setJoinRule(settings.join_rule);
    setGuestAccess(settings.guest_access);
    setHistoryVisibility(settings.history_visibility);
    setDirectoryVisibility(settings.directory_visibility);
    setError(null);
  };

  return (
    <div className="space-y-10">
      {error && <ErrorNotice message={error} />}

      {warnings.map((warning) => (
        <WarningNotice key={warning} message={warning} />
      ))}

      <div className="space-y-4">
        <div className="space-y-1">
          <SettingsControlRow
            htmlFor={joinRuleId}
            title={t("spaceSettings.visibility.fields.joinRule", { defaultValue: "Join rule" })}
            description={(
              <ProtocolValue
                label={t("spaceSettings.visibility.protocolValue", {
                  defaultValue: "Current protocol value: {{value}}",
                  value: settings.join_rule_raw ?? "invite",
                })}
              />
            )}
          >
            <Select
              value={joinRule}
              onValueChange={(value) => setJoinRule(value as SpaceJoinRule)}
              disabled={!canEditJoinRule || isSaving}
            >
              <SelectTrigger
                id={joinRuleId}
                aria-describedby={`${joinRuleId}-description`}
                className="w-full min-w-0"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {joinRuleOptions.map((value) => (
                  <SelectItem
                    key={value}
                    value={value}
                    disabled={unsupportedJoinRuleOptions.has(value)}
                  >
                    {joinRuleLabel(value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsControlRow>

          <SettingsToggleRow
            title={t("spaceSettings.visibility.fields.guestAccess", {
              defaultValue: "Allow guest access",
            })}
            description={(
              <div className="space-y-1">
                <p>
                  {t("spaceSettings.visibility.guestAccessDescription", {
                    defaultValue: "Let guest users join when the homeserver supports guests.",
                  })}
                </p>
                <ProtocolValue
                  label={t("spaceSettings.visibility.protocolValue", {
                    defaultValue: "Current protocol value: {{value}}",
                    value: settings.guest_access_raw,
                  })}
                />
              </div>
            )}
            checked={guestAccess === "CanJoin"}
            disabled={!canEditGuestAccess || isSaving}
            onCheckedChange={(checked) => setGuestAccess(checked ? "CanJoin" : "Forbidden")}
            switchAriaLabel={t("spaceSettings.visibility.fields.guestAccess", {
              defaultValue: "Allow guest access",
            })}
          />

          <SettingsControlRow
            htmlFor={historyVisibilityId}
            title={t("spaceSettings.visibility.fields.historyVisibility", {
              defaultValue: "History visibility",
            })}
            description={(
              <ProtocolValue
                label={t("spaceSettings.visibility.protocolValue", {
                  defaultValue: "Current protocol value: {{value}}",
                  value: settings.history_visibility_raw,
                })}
              />
            )}
          >
            <Select
              value={historyVisibility}
              onValueChange={(value) => setHistoryVisibility(value as SpaceHistoryVisibility)}
              disabled={!canEditHistoryVisibility || isSaving}
            >
              <SelectTrigger
                id={historyVisibilityId}
                aria-describedby={`${historyVisibilityId}-description`}
                className="w-full min-w-0"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {historyVisibilityOptions.map((value) => (
                  <SelectItem key={value} value={value} disabled={value === "Custom"}>
                    {historyVisibilityLabel(value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsControlRow>

          <SettingsToggleRow
            title={t("spaceSettings.visibility.fields.directoryVisibility", {
              defaultValue: "List in space directory",
            })}
            description={(
              <div className="space-y-1">
                <p>
                  {t("spaceSettings.visibility.directoryVisibilityDescription", {
                    defaultValue: "Make this public space discoverable in the public space directory.",
                  })}
                </p>
                <ProtocolValue
                  label={t("spaceSettings.visibility.protocolValue", {
                    defaultValue: "Current protocol value: {{value}}",
                    value: settings.directory_visibility_raw
                      ?? settings.directory_visibility.toLowerCase(),
                  })}
                />
              </div>
            )}
            checked={directoryVisibility === "Public"}
            disabled={!canEditDirectoryVisibility || isSaving}
            onCheckedChange={(checked) =>
              setDirectoryVisibility(checked ? "Public" : "Private")
            }
            switchAriaLabel={t("spaceSettings.visibility.fields.directoryVisibility", {
              defaultValue: "List in space directory",
            })}
          />
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button
            type="button"
            variant="ghost"
            disabled={!isDirty || isSaving}
            onClick={handleCancel}
          >
            <X className="h-4 w-4" />
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            type="button"
            onClick={() => void handleSave()}
            disabled={!isDirty || !canSave || isSaving}
          >
            <Check className="h-4 w-4" />
            {isSaving
              ? t("common.actions.saving", { defaultValue: "Saving..." })
              : t("common.actions.save", { defaultValue: "Save" })}
          </Button>
        </div>
      </div>

      <AliasManagement
        altAliases={settings.alt_aliases}
        canEdit={canChangeVisibility}
        canonicalAlias={settings.canonical_alias}
        clientId={space.client_id}
        commands={{
          addLocalAlias: spaceBridge.addSpaceLocalAlias,
          removeLocalAlias: spaceBridge.removeSpaceLocalAlias,
          setCanonicalAlias: spaceBridge.setSpaceCanonicalAlias,
        }}
        onChanged={async () => {
          await fetchSpaces(space.client_id);
          await onReloadSettings();
        }}
        permalink={settings.permalink}
        roomId={space.space_id}
        scope="space"
      />
    </div>
  );
}
