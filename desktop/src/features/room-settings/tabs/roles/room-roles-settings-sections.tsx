import { useId } from "react";
import { Check, Plus, RotateCcw, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  RoomPowerLevelEvent,
  RoomPowerLevelState,
  RoomPowerLevelUser,
} from "@/core/types";
import { SettingsControlRow, SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import {
  commonRoomPowerLevelEvents,
  parsePowerLevelDraft,
  roomPowerLevelDefaultFields,
  type RoomPowerLevelDefaultKey,
} from "../../model/room-power-levels";
import {
  initialsForUser,
  PowerLevelBadge,
  PowerLevelSelector,
} from "./room-roles-settings-shared";

interface DefaultsSectionProps {
  actingKey: string | null;
  canEdit: boolean;
  canSaveDefaults: boolean;
  defaultDraft: Record<RoomPowerLevelDefaultKey, string>;
  hasEdits: boolean;
  isActing: boolean;
  onCancel: () => void;
  onDraftChange: (key: RoomPowerLevelDefaultKey, value: string) => void;
  onSave: () => void;
  powerLevels: RoomPowerLevelState;
}

export function RoomPowerLevelDefaultsSection({
  actingKey,
  canEdit,
  canSaveDefaults,
  defaultDraft,
  hasEdits,
  isActing,
  onCancel,
  onDraftChange,
  onSave,
  powerLevels,
}: DefaultsSectionProps) {
  const { t } = useTranslation();
  const idPrefix = useId();

  return (
    <SettingsPanel
      heading={(
        <SettingsPanelHeading
          title={t("roomSettings.roles.defaults.title", { defaultValue: "Default power levels" })}
          description={t("roomSettings.roles.defaults.description", {
            defaultValue: "Set the baseline thresholds for room actions.",
          })}
        />
      )}
      action={(
        <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          {powerLevels.current_user_power_level === null
            ? t("roomSettings.roles.currentPowerInfinite", { defaultValue: "Current: infinite" })
            : t("roomSettings.roles.currentPower", {
                defaultValue: "Current: {{level}}",
                level: powerLevels.current_user_power_level,
              })}
        </div>
      )}
    >
      <div className="space-y-1">
        {roomPowerLevelDefaultFields.map((field) => {
          const selectId = `${idPrefix}-${field.key}`;
          return (
            <SettingsControlRow
              key={field.key}
              htmlFor={selectId}
              title={(
                <span className="flex flex-wrap items-center gap-2">
                  <span>{field.label}</span>
                  <PowerLevelBadge value={powerLevels.defaults[field.key]} />
                </span>
              )}
              description={field.description}
            >
              <PowerLevelSelector
                selectId={selectId}
                selectDescribedBy={`${selectId}-description`}
                value={defaultDraft[field.key]}
                disabled={!canEdit || isActing}
                onChange={(value) => onDraftChange(field.key, value)}
                aria-label={field.label}
              />
            </SettingsControlRow>
          );
        })}
      </div>

      <div className="flex justify-end gap-2 pt-2">
        <Button
          type="button"
          variant="ghost"
          disabled={!hasEdits || isActing}
          onClick={onCancel}
        >
          <X className="h-4 w-4" />
          {t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
        <Button type="button" disabled={!canSaveDefaults} onClick={onSave}>
          <Check className="h-4 w-4" />
          {actingKey === "defaults"
            ? t("common.actions.saving", { defaultValue: "Saving..." })
            : t("common.actions.save", { defaultValue: "Save" })}
        </Button>
      </div>
    </SettingsPanel>
  );
}

interface EventOverridesSectionProps {
  canAddEvent: boolean;
  canEdit: boolean;
  eventDatalistId?: string;
  eventDrafts: Record<string, string>;
  eventOptions?: readonly string[];
  isActing: boolean;
  newEventPowerLevel: string;
  newEventType: string;
  onEventAdd: () => void;
  onEventDraftChange: (eventType: string, value: string) => void;
  onEventReset: (eventType: string) => void;
  onEventSave: (event: RoomPowerLevelEvent) => void;
  onNewEventPowerLevelChange: (value: string) => void;
  onNewEventTypeChange: (value: string) => void;
  powerLevels: RoomPowerLevelState;
}

export function RoomPowerLevelEventOverridesSection({
  canAddEvent,
  canEdit,
  eventDatalistId,
  eventDrafts,
  eventOptions,
  isActing,
  newEventPowerLevel,
  newEventType,
  onEventAdd,
  onEventDraftChange,
  onEventReset,
  onEventSave,
  onNewEventPowerLevelChange,
  onNewEventTypeChange,
  powerLevels,
}: EventOverridesSectionProps) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const datalistId = eventDatalistId ?? "room-role-common-events";
  const options = eventOptions ?? commonRoomPowerLevelEvents;

  return (
    <SettingsPanel
      heading={(
        <SettingsPanelHeading
          title={t("roomSettings.roles.events.title", { defaultValue: "Event overrides" })}
          description={t("roomSettings.roles.events.description", {
            defaultValue: "Override thresholds for specific Matrix event types.",
          })}
        />
      )}
    >
      {powerLevels.events.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.roles.events.empty", {
            defaultValue: "No event overrides are currently set.",
          })}
        </p>
      ) : (
        <div className="space-y-1">
          {powerLevels.events.map((event, index) => {
            const selectId = `${idPrefix}-event-${index}`;
            const draft = eventDrafts[event.event_type] ?? "";
            const parsed = parsePowerLevelDraft(draft);
            const dirty = parsed !== null && parsed !== event.power_level;
            const max = powerLevels.current_user_power_level ?? Infinity;
            const rowDisabled = !canEdit || isActing || event.power_level > max;
            return (
              <SettingsControlRow
                key={event.event_type}
                htmlFor={selectId}
                title={<span className="block truncate">{event.event_type}</span>}
                description={t("roomSettings.roles.events.current", {
                  defaultValue: "Current: {{level}}",
                  level: event.power_level,
                })}
              >
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <PowerLevelSelector
                      selectId={selectId}
                      selectDescribedBy={`${selectId}-description`}
                      value={draft}
                      disabled={rowDisabled}
                      onChange={(value) => onEventDraftChange(event.event_type, value)}
                      aria-label={t("roomSettings.roles.events.editPower", {
                        defaultValue: "Event power level",
                      })}
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={!dirty || rowDisabled || (parsed !== null && parsed > max)}
                      aria-label={t("common.actions.save", { defaultValue: "Save" })}
                      onClick={() => onEventSave(event)}
                    >
                      <Check className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={rowDisabled}
                      aria-label={t("roomSettings.roles.events.reset", {
                        defaultValue: "Reset event override",
                      })}
                      onClick={() => onEventReset(event.event_type)}
                    >
                      <RotateCcw className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </SettingsControlRow>
            );
          })}
        </div>
      )}

      <datalist id={datalistId}>
        {options.map((eventType) => (
          <option key={eventType} value={eventType} />
        ))}
      </datalist>
      <div className="grid gap-3 pt-2 md:grid-cols-[minmax(0,1fr)_16rem_auto] md:items-center">
        <Input
          value={newEventType}
          list={datalistId}
          placeholder="m.room.message"
          disabled={!canEdit || isActing}
          onChange={(event) => onNewEventTypeChange(event.target.value)}
          aria-label={t("roomSettings.roles.events.type", { defaultValue: "Event type" })}
        />
        <PowerLevelSelector
          value={newEventPowerLevel}
          disabled={!canEdit || isActing}
          onChange={onNewEventPowerLevelChange}
          aria-label={t("roomSettings.roles.events.power", { defaultValue: "Power level" })}
        />
        <Button type="button" disabled={!canAddEvent} onClick={onEventAdd}>
          <Plus className="h-4 w-4" />
          {t("common.actions.add", { defaultValue: "Add" })}
        </Button>
      </div>
    </SettingsPanel>
  );
}

interface UserPowerLevelsSectionProps {
  canEdit: boolean;
  isActing: boolean;
  onUserDraftChange: (userId: string, value: string) => void;
  onUserReset: (userId: string) => void;
  onUserSave: (user: RoomPowerLevelUser) => void;
  powerLevels: RoomPowerLevelState;
  userDrafts: Record<string, string>;
}

export function RoomUserPowerLevelsSection({
  canEdit,
  isActing,
  onUserDraftChange,
  onUserReset,
  onUserSave,
  powerLevels,
  userDrafts,
}: UserPowerLevelsSectionProps) {
  const { t } = useTranslation();
  const idPrefix = useId();

  return (
    <SettingsPanel
      heading={(
        <SettingsPanelHeading
          title={t("roomSettings.roles.users.title", { defaultValue: "Explicit user roles" })}
          description={t("roomSettings.roles.users.description", {
            defaultValue: "Edit users with explicit Matrix power levels.",
          })}
        />
      )}
    >
      {powerLevels.users.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.roles.users.empty", {
            defaultValue: "No users have explicit power levels.",
          })}
        </p>
      ) : (
        <div className="space-y-1">
          {powerLevels.users.map((user, index) => {
            const selectId = `${idPrefix}-user-${index}`;
            const draft = userDrafts[user.user_id] ?? "";
            const parsed = parsePowerLevelDraft(draft);
            const dirty = parsed !== null && parsed !== user.power_level;
            const rowDisabled = !canEdit || !user.can_edit || isActing;
            return (
              <SettingsControlRow
                key={user.user_id}
                htmlFor={selectId}
                title={(
                  <span className="flex min-w-0 items-center gap-3">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-secondary text-xs font-semibold text-secondary-foreground">
                      {initialsForUser(user)}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {user.display_name ?? user.user_id}
                      </span>
                      <span className="block truncate text-xs font-normal text-muted-foreground">
                        {user.user_id}
                      </span>
                    </span>
                  </span>
                )}
              >
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <PowerLevelSelector
                      selectId={selectId}
                      value={draft}
                      disabled={rowDisabled}
                      onChange={(value) => onUserDraftChange(user.user_id, value)}
                      aria-label={t("roomSettings.roles.users.editPower", {
                        defaultValue: "User power level",
                      })}
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={!dirty || rowDisabled || (parsed !== null && parsed > (powerLevels.current_user_power_level ?? Infinity))}
                      aria-label={t("common.actions.save", { defaultValue: "Save" })}
                      onClick={() => onUserSave(user)}
                    >
                      <Check className="h-4 w-4" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={!canEdit || !user.can_edit || isActing}
                      aria-label={t("roomSettings.roles.users.reset", {
                        defaultValue: "Reset user power level",
                      })}
                      onClick={() => onUserReset(user.user_id)}
                    >
                      <RotateCcw className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              </SettingsControlRow>
            );
          })}
        </div>
      )}
    </SettingsPanel>
  );
}
