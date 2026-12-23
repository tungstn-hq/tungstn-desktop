import { useCallback, useEffect, useId, useState } from "react";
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
import * as roomBridge from "@/core/bridge/rooms";
import type {
  RoomAccessSettingsState,
  RoomDirectoryVisibility,
  RoomGuestAccess,
  RoomHistoryVisibility,
  RoomJoinRule,
} from "@/core/types";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import { AliasManagement } from "@/shared/aliases/alias-management";
import { SettingsControlRow, SettingsToggleRow } from "@/shared/settings-shell";
import {
  canEditRoomHistoryVisibility,
  canEditRoomJoinRule,
  defaultRoomAccessPermissions,
  roomHistoryVisibilityLabel,
  roomJoinRuleLabel,
  unsupportedRoomJoinRules,
} from "../../model/room-access-settings";
import {
  ErrorNotice,
  ProtocolValue,
  WarningNotice,
  roomAccessWarnings,
} from "./room-access-settings-shared";

const joinRuleOptions: RoomJoinRule[] = [
  "Public",
  "Invite",
  "Knock",
  "Private",
  "Restricted",
  "KnockRestricted",
  "Custom",
  "Unknown",
];

const historyVisibilityOptions: RoomHistoryVisibility[] = [
  "WorldReadable",
  "Shared",
  "Invited",
  "Joined",
  "Custom",
];

export function RoomAccessSettingsTab({
  reloadRoom,
  reloadSpaces,
  room,
}: RoomSettingsContext) {
  const { t } = useTranslation();
  const joinRuleId = useId();
  const historyVisibilityId = useId();
  const [settings, setSettings] = useState<RoomAccessSettingsState | null>(null);
  const [joinRule, setJoinRule] = useState<RoomJoinRule>("Invite");
  const [guestAccess, setGuestAccess] = useState<RoomGuestAccess>("Forbidden");
  const [historyVisibility, setHistoryVisibility] = useState<RoomHistoryVisibility>("Shared");
  const [directoryVisibility, setDirectoryVisibility] =
    useState<RoomDirectoryVisibility>("Private");
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applySettingsToDraft = useCallback((next: RoomAccessSettingsState) => {
    setSettings(next);
    setJoinRule(next.join_rule);
    setGuestAccess(next.guest_access);
    setHistoryVisibility(next.history_visibility);
    setDirectoryVisibility(next.directory_visibility);
  }, []);

  const loadSettings = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      applySettingsToDraft(
        await roomBridge.getRoomAccessSettings(room.client_id, room.room_id),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLoading(false);
    }
  }, [applySettingsToDraft, room.client_id, room.room_id]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  if (isLoading && !settings) {
    return (
      <p className="text-sm text-muted-foreground">
        {t("roomSettings.access.loading", { defaultValue: "Loading access settings..." })}
      </p>
    );
  }

  if (!settings) {
    return error ? <ErrorNotice message={error} /> : null;
  }

  const permissions = settings.permissions ?? defaultRoomAccessPermissions;
  const canChangeVisibility = permissions.can_change_visibility;
  const canEditJoinRule = canChangeVisibility && canEditRoomJoinRule(settings.join_rule);
  const canEditGuestAccess = canChangeVisibility && settings.guest_access !== "Custom";
  const canEditHistoryVisibility =
    canChangeVisibility && canEditRoomHistoryVisibility(settings.history_visibility);
  const canEditCanonicalAlias = canChangeVisibility;
  const canEditDirectoryVisibility =
    settings.directory_visibility_supported && settings.can_change_directory_visibility;
  const joinRuleDirty = joinRule !== settings.join_rule;
  const guestAccessDirty = guestAccess !== settings.guest_access;
  const historyVisibilityDirty = historyVisibility !== settings.history_visibility;
  const directoryVisibilityDirty = directoryVisibility !== settings.directory_visibility;
  const isDirty =
    joinRuleDirty || guestAccessDirty || historyVisibilityDirty || directoryVisibilityDirty;
  const canSave =
    (joinRuleDirty && canEditJoinRule) ||
    (guestAccessDirty && canEditGuestAccess) ||
    (historyVisibilityDirty && canEditHistoryVisibility) ||
    (directoryVisibilityDirty && canEditDirectoryVisibility);
  const warnings = roomAccessWarnings({
    canonicalAlias: settings.canonical_alias ?? "",
    historyVisibility,
    isEncrypted: settings.is_encrypted,
    joinRule,
    originalJoinRule: settings.join_rule,
    t,
  });

  const handleSave = async () => {
    setIsSaving(true);
    setError(null);
    try {
      if (joinRuleDirty && canEditJoinRule) {
        await roomBridge.setRoomJoinRule(room.client_id, room.room_id, joinRule);
      }
      if (guestAccessDirty && canEditGuestAccess) {
        await roomBridge.setRoomGuestAccess(room.client_id, room.room_id, guestAccess);
      }
      if (historyVisibilityDirty && canEditHistoryVisibility) {
        await roomBridge.setRoomHistoryVisibility(
          room.client_id,
          room.room_id,
          historyVisibility,
        );
      }
      if (directoryVisibilityDirty && canEditDirectoryVisibility) {
        await roomBridge.setRoomDirectoryVisibility(
          room.client_id,
          room.room_id,
          directoryVisibility,
        );
      }
      await reloadRoom();
      await reloadSpaces();
      await loadSettings();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    applySettingsToDraft(settings);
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
            title={t("roomSettings.access.fields.joinRule", { defaultValue: "Join rule" })}
            description={(
              <ProtocolValue
                label={t("roomSettings.access.protocolValue", {
                  defaultValue: "Current protocol value: {{value}}",
                  value: settings.join_rule_raw ?? "invite",
                })}
              />
            )}
          >
            <Select
              value={joinRule}
              onValueChange={(value) => setJoinRule(value as RoomJoinRule)}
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
                    disabled={unsupportedRoomJoinRules.has(value)}
                  >
                    {roomJoinRuleLabel(value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsControlRow>

          <SettingsToggleRow
            title={t("roomSettings.access.fields.guestAccess", { defaultValue: "Allow guest access" })}
            description={(
              <div className="space-y-1">
                <p>
                  {t("roomSettings.access.guestAccessDescription", {
                    defaultValue: "Let guest users join when the homeserver supports guests.",
                  })}
                </p>
                <ProtocolValue
                  label={t("roomSettings.access.protocolValue", {
                    defaultValue: "Current protocol value: {{value}}",
                    value: settings.guest_access_raw,
                  })}
                />
              </div>
            )}
            checked={guestAccess === "CanJoin"}
            disabled={!canEditGuestAccess || isSaving}
            onCheckedChange={(checked) => setGuestAccess(checked ? "CanJoin" : "Forbidden")}
            switchAriaLabel={t("roomSettings.access.fields.guestAccess", {
              defaultValue: "Allow guest access",
            })}
          />

          <SettingsControlRow
            htmlFor={historyVisibilityId}
            title={t("roomSettings.access.fields.historyVisibility", {
              defaultValue: "History visibility",
            })}
            description={(
              <ProtocolValue
                label={t("roomSettings.access.protocolValue", {
                  defaultValue: "Current protocol value: {{value}}",
                  value: settings.history_visibility_raw,
                })}
              />
            )}
          >
            <Select
              value={historyVisibility}
              onValueChange={(value) => setHistoryVisibility(value as RoomHistoryVisibility)}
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
                    {roomHistoryVisibilityLabel(value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingsControlRow>

          <SettingsToggleRow
            title={t("roomSettings.access.fields.directoryVisibility", {
              defaultValue: "List in room directory",
            })}
            description={(
              <div className="space-y-1">
                <p>
                  {t("roomSettings.access.directoryVisibilityDescription", {
                    defaultValue: "Make this room discoverable in the public room directory.",
                  })}
                </p>
                <ProtocolValue
                  label={t("roomSettings.access.protocolValue", {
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
            switchAriaLabel={t("roomSettings.access.fields.directoryVisibility", {
              defaultValue: "List in room directory",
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
        canEdit={canEditCanonicalAlias}
        canonicalAlias={settings.canonical_alias}
        clientId={room.client_id}
        onChanged={async () => {
          await reloadRoom();
          await reloadSpaces();
          await loadSettings();
        }}
        permalink={settings.permalink}
        roomId={room.room_id}
      />
    </div>
  );
}
