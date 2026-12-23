import { useId, type ReactNode } from "react";
import { Check, Plus, RotateCcw, Volume2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type {
  RoomModerationMember,
  RoomModerationState,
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

interface ModerationSectionProps {
  actingKey: string | null;
  isActing: boolean;
  moderationState: RoomModerationState;
  onUnbanUser: (userId: string) => void;
  onUnmuteUser: (userId: string) => void;
  targetKind: "room" | "space";
}

export function RoomModerationSection({
  actingKey,
  isActing,
  moderationState,
  onUnbanUser,
  onUnmuteUser,
  targetKind,
}: ModerationSectionProps) {
  const { t } = useTranslation();
  const targetLabel = targetKind === "space"
    ? t("spaceSettings.roles.target", { defaultValue: "space" })
    : t("roomSettings.roles.target", { defaultValue: "room" });

  return (
    <SettingsPanel
      heading={(
        <SettingsPanelHeading
          title={t("roomSettings.roles.moderation.title", { defaultValue: "Moderation" })}
          description={t("roomSettings.roles.moderation.description", {
            defaultValue: "Review muted and banned users for this {{target}}.",
            target: targetLabel,
          })}
        />
      )}
    >

      {moderationState.muted_users.length > 0 && (
        <div className="space-y-2">
          <h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("roomSettings.roles.moderation.mutedTitle", {
              defaultValue: "Muted users",
            })}
          </h5>
          <ul className="space-y-1">
            {moderationState.muted_users.map((member) => {
              const actionKey = `moderation:unmute:${member.user_id}` as const;
              return (
                <ModerationMemberRow
                  key={member.user_id}
                  actionIcon={<Volume2 className="h-4 w-4" />}
                  actionLabel={t("roomSettings.roles.moderation.unmute", {
                    defaultValue: "Unmute",
                  })}
                  actionDisabled={!member.can_unmute || isActing}
                  actionPending={actingKey === actionKey}
                  details={t("roomSettings.roles.moderation.mutedDetails", {
                    defaultValue: "Power {{level}}; message threshold {{threshold}}",
                    level: member.power_level ?? t("common.unknown", { defaultValue: "unknown" }),
                    threshold: moderationState.message_send_power_level,
                  })}
                  member={member}
                  onAction={() => onUnmuteUser(member.user_id)}
                />
              );
            })}
          </ul>
        </div>
      )}

      {moderationState.banned_users.length > 0 && (
        <div className="space-y-2">
          <h5 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t("roomSettings.roles.moderation.bannedTitle", {
              defaultValue: "Banned users",
            })}
          </h5>
          <ul className="space-y-1">
            {moderationState.banned_users.map((member) => {
              const actionKey = `moderation:unban:${member.user_id}` as const;
              return (
                <ModerationMemberRow
                  key={member.user_id}
                  actionIcon={<RotateCcw className="h-4 w-4" />}
                  actionLabel={t("roomSettings.roles.moderation.unban", {
                    defaultValue: "Unban",
                  })}
                  actionDisabled={!member.can_unban || isActing}
                  actionPending={actingKey === actionKey}
                  details={bannedMemberDetails(member)}
                  member={member}
                  onAction={() => onUnbanUser(member.user_id)}
                  tone="destructive"
                />
              );
            })}
          </ul>
        </div>
      )}
    </SettingsPanel>
  );
}

interface ModerationMemberRowProps {
  actionDisabled: boolean;
  actionIcon: ReactNode;
  actionLabel: string;
  actionPending: boolean;
  details: string;
  member: RoomModerationMember;
  onAction: () => void;
  tone?: "default" | "destructive";
}

function ModerationMemberRow({
  actionDisabled,
  actionIcon,
  actionLabel,
  actionPending,
  details,
  member,
  onAction,
  tone = "default",
}: ModerationMemberRowProps) {
  const { t } = useTranslation();
  const displayName = member.display_name ?? member.user_id;

  return (
    <li className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3">
      <div className="flex min-w-0 flex-1 basis-40 items-center gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-secondary text-xs font-semibold text-secondary-foreground">
          {initialsForModerationMember(member)}
        </div>
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-foreground">{displayName}</div>
          <div className="truncate text-xs text-muted-foreground">{member.user_id}</div>
          <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">{details}</div>
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-end">
        <Button
          type="button"
          size="sm"
          variant={tone === "destructive" ? "destructive-outline" : "secondary"}
          disabled={actionDisabled}
          onClick={onAction}
        >
          {actionIcon}
          {actionPending ? t("common.actions.saving", { defaultValue: "Saving..." }) : actionLabel}
        </Button>
      </div>
    </li>
  );
}

function initialsForModerationMember(member: RoomModerationMember): string {
  const source = member.display_name || member.user_id;
  return source
    .split(/[\s:_@.-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("") || "?";
}

function bannedMemberDetails(member: RoomModerationMember): string {
  const parts: string[] = [];
  if (member.reason) {
    parts.push(`Reason: ${member.reason}`);
  }
  const actedBy = member.acted_by_display_name ?? member.acted_by;
  if (actedBy) {
    parts.push(`Banned by ${actedBy}`);
  }
  return parts.join(" · ") || "No ban reason recorded.";
}
