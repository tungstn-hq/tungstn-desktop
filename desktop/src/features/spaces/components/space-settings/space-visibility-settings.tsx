import { useEffect, useId, useState } from "react";
import { Check, X } from "lucide-react";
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
import { AliasManagement } from "@/shared/aliases/alias-management";
import { SettingsControlRow, SettingsToggleRow } from "@/shared/settings-shell";
import type {
  RoomDirectoryVisibility,
  SpaceGuestAccess,
  SpaceHistoryVisibility,
  SpaceJoinRule,
  SpaceSettingsState,
  SpaceSummary,
} from "@/core/types";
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

const unsupportedJoinRuleOptions = new Set<SpaceJoinRule>(["Restricted", "KnockRestricted", "Custom"]);
const historyVisibilityOptions: SpaceHistoryVisibility[] = ["WorldReadable", "Shared", "Invited", "Joined", "Custom"];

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

  const isPublicSpace = settings.join_rule === "Public";
  const showDirectoryVisibility =
    isPublicSpace && settings.directory_visibility_supported;
  const directoryVisibilityDirty =
    showDirectoryVisibility && directoryVisibility !== settings.directory_visibility;
  const isDirty =
    joinRule !== settings.join_rule ||
    guestAccess !== settings.guest_access ||
    historyVisibility !== settings.history_visibility ||
    directoryVisibilityDirty;
  const canSave =
    ((joinRule !== settings.join_rule ||
      guestAccess !== settings.guest_access ||
      historyVisibility !== settings.history_visibility) &&
      permissions.can_change_visibility) ||
    (directoryVisibilityDirty && settings.can_change_directory_visibility);

  const handleSave = async () => {
    setIsSaving(true);
    setError(null);
    try {
      if (joinRule !== settings.join_rule) {
        await spaceBridge.setSpaceJoinRule(space.client_id, space.space_id, joinRule);
      }
      if (guestAccess !== settings.guest_access) {
        await spaceBridge.setSpaceGuestAccess(space.client_id, space.space_id, guestAccess);
      }
      if (historyVisibility !== settings.history_visibility) {
        await spaceBridge.setSpaceHistoryVisibility(space.client_id, space.space_id, historyVisibility);
      }
      if (directoryVisibilityDirty && settings.can_change_directory_visibility) {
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

      <div className="space-y-4">
        <div className="space-y-1">
          <SettingsControlRow
            htmlFor={joinRuleId}
            title={t("spaceSettings.visibility.fields.joinRule", { defaultValue: "Join rule" })}
            description={t("spaceSettings.visibility.joinRuleRaw", {
              defaultValue: "Current protocol value: {{value}}",
              value: settings.join_rule_raw ?? "invite",
            })}
          >
            <Select
              value={joinRule}
              onValueChange={(value) => setJoinRule(value as SpaceJoinRule)}
              disabled={!permissions.can_change_visibility || isSaving}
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
                  <SelectItem key={value} value={value} disabled={unsupportedJoinRuleOptions.has(value)}>
                    {joinRuleLabel(value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsControlRow>

          <SettingsToggleRow
            title={t("spaceSettings.visibility.fields.guestAccess", { defaultValue: "Allow guest access" })}
            description={t("spaceSettings.visibility.guestAccessDescription", {
              defaultValue: "Let guest users join when the homeserver supports guests.",
            })}
            checked={guestAccess === "CanJoin"}
            disabled={!permissions.can_change_visibility || isSaving || guestAccess === "Custom"}
            onCheckedChange={(checked) => setGuestAccess(checked ? "CanJoin" : "Forbidden")}
            switchAriaLabel={t("spaceSettings.visibility.fields.guestAccess", { defaultValue: "Allow guest access" })}
          />

          <SettingsControlRow
            htmlFor={historyVisibilityId}
            title={t("spaceSettings.visibility.fields.historyVisibility", { defaultValue: "History visibility" })}
          >
            <Select
              value={historyVisibility}
              onValueChange={(value) => setHistoryVisibility(value as SpaceHistoryVisibility)}
              disabled={!permissions.can_change_visibility || isSaving}
            >
              <SelectTrigger id={historyVisibilityId} className="w-full min-w-0">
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

          {showDirectoryVisibility && (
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
                  <p>
                    {t("spaceSettings.visibility.directoryVisibilityRaw", {
                      defaultValue: "Current protocol value: {{value}}",
                      value: settings.directory_visibility_raw
                        ?? settings.directory_visibility.toLowerCase(),
                    })}
                  </p>
                </div>
              )}
              checked={directoryVisibility === "Public"}
              disabled={!settings.can_change_directory_visibility || isSaving}
              onCheckedChange={(checked) =>
                setDirectoryVisibility(checked ? "Public" : "Private")
              }
              switchAriaLabel={t("spaceSettings.visibility.fields.directoryVisibility", {
                defaultValue: "List in space directory",
              })}
            />
          )}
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

      {isPublicSpace && (
        <AliasManagement
          altAliases={settings.alt_aliases}
          canEdit={permissions.can_change_visibility}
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
      )}
    </div>
  );
}
