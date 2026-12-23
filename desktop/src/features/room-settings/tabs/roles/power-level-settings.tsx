import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import { useRoomPeople } from "../../context/room-people-context";
import {
  buildRoomPowerLevelDefaultsPatch, defaultsToDraft, hasInvalidPowerLevelDraft, parsePowerLevelDraft,
  type RoomPowerLevelDefaultKey,
} from "../../model/room-power-levels";
import { PowerLevelTagsSection } from "./power-level-tags-section";
import { RoomPermissionRules } from "./room-permission-rules";
import {
  RoomPowerLevelDefaultsSection, RoomPowerLevelEventOverridesSection, RoomModerationSection, RoomUserPowerLevelsSection,
} from "./room-roles-settings-sections";
import { ErrorNotice } from "./room-roles-settings-shared";

interface PowerLevelSettingsProps {
  eventDatalistId?: string;
  eventOptions?: readonly string[];
}

export function PowerLevelSettings({ eventDatalistId, eventOptions }: PowerLevelSettingsProps) {
  const { t } = useTranslation();
  const { clientId, roomId, kind, levels, moderation, saving, loading, refreshError, levelsError, tagsError, moderationError, reload, save } = useRoomPeople();
  const [defaultEdits, setDefaultEdits] = useState<Partial<Record<RoomPowerLevelDefaultKey, string>>>({});
  const [eventEdits, setEventEdits] = useState<Record<string, string>>({});
  const [userEdits, setUserEdits] = useState<Record<string, string>>({});
  const [newEventType, setNewEventType] = useState("");
  const [newEventPowerLevel, setNewEventPowerLevel] = useState("50");
  const [actingKey, setActingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = saving || loading;

  async function apply(key: string, write: () => Promise<void>, resetDraft?: () => void) {
    setActingKey(key);
    setError(null);
    try {
      await save(write);
      resetDraft?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setActingKey(null);
    }
  }

  const problem = error ?? refreshError ?? levelsError ?? tagsError ?? moderationError;
  const notice = problem && (
    <div className="space-y-2">
      <ErrorNotice message={problem} />
      <Button size="sm" variant="outline" disabled={busy} onClick={() => { setError(null); void reload(); }}>
        {t("common.actions.retry", { defaultValue: "Retry" })}
      </Button>
    </div>
  );
  if (!levels) return notice || <p className="text-sm text-muted-foreground">
    {t("roomSettings.roles.loading", { defaultValue: "Loading roles..." })}
  </p>;

  const defaultDraft = { ...defaultsToDraft(levels.defaults), ...defaultEdits };
  const defaultsPatch = buildRoomPowerLevelDefaultsPatch(levels.defaults, defaultDraft);
  const events = Object.fromEntries(levels.events.map((event) => [event.event_type, String(event.power_level)]));
  const users = Object.fromEntries(levels.users.map((user) => [user.user_id, String(user.power_level)]));
  const newLevel = parsePowerLevelDraft(newEventPowerLevel);
  const max = levels.current_user_power_level ?? Infinity;
  const canEdit = levels.can_edit;
  const canSaveDefaults = Object.entries(defaultsPatch ?? {}).every(([key, next]) => next === null
    || (next <= max && levels.defaults[key as RoomPowerLevelDefaultKey] <= max));

  function changeEvent(eventType: string, value: number | null) {
    const { [eventType]: _, ...remaining } = eventEdits;
    return apply(`event:${eventType}`, () => roomBridge.setRoomEventPowerLevel(clientId, roomId, eventType, value),
      () => setEventEdits(remaining));
  }
  function changeUser(userId: string, value: number | null) {
    const { [userId]: _, ...remaining } = userEdits;
    return apply(`user:${userId}`, () => roomBridge.setRoomUserPowerLevel(clientId, roomId, userId, value),
      () => setUserEdits(remaining));
  }

  return (
    <div className="space-y-10">
      {notice}
      <PowerLevelTagsSection />
      <RoomPermissionRules levels={levels} />
      <Collapsible className="min-w-0">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" className="group">
            {t("roomPeople.advanced", { defaultValue: "Advanced permissions" })}
            <ChevronDown aria-hidden="true" className="size-4 group-data-[state=open]:rotate-180" />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="min-w-0 space-y-10 pt-4">
          <RoomPowerLevelDefaultsSection
            actingKey={actingKey} canEdit={canEdit} isActing={busy} powerLevels={levels}
            canSaveDefaults={canEdit && canSaveDefaults && !!defaultsPatch && !hasInvalidPowerLevelDraft(defaultDraft) && !busy}
            defaultDraft={defaultDraft} hasEdits={Object.keys(defaultEdits).length > 0}
            onDraftChange={(key, value) => setDefaultEdits((old) => ({ ...old, [key]: value }))}
            onCancel={() => { setDefaultEdits({}); setError(null); }}
            onSave={() => defaultsPatch && void apply("defaults",
              () => roomBridge.updateRoomPowerLevelDefaults(clientId, roomId, defaultsPatch), () => setDefaultEdits({}))}
          />
          <RoomPowerLevelEventOverridesSection
            canAddEvent={canEdit && !!newEventType.trim() && !Object.hasOwn(events, newEventType.trim()) && newLevel !== null && newLevel <= max && !busy}
            canEdit={canEdit} isActing={busy} powerLevels={levels}
            eventDatalistId={eventDatalistId} eventDrafts={{ ...events, ...eventEdits }} eventOptions={eventOptions}
            newEventType={newEventType} newEventPowerLevel={newEventPowerLevel}
            onNewEventTypeChange={setNewEventType} onNewEventPowerLevelChange={setNewEventPowerLevel}
            onEventDraftChange={(type, value) => setEventEdits((old) => ({ ...old, [type]: value }))}
            onEventSave={(event) => {
              const value = parsePowerLevelDraft(eventEdits[event.event_type] ?? "");
              if (value !== null) void changeEvent(event.event_type, value);
            }}
            onEventReset={(type) => void changeEvent(type, null)}
            onEventAdd={() => newLevel !== null && void apply("new-event",
              () => roomBridge.setRoomEventPowerLevel(clientId, roomId, newEventType.trim(), newLevel),
              () => { setNewEventType(""); setNewEventPowerLevel("50"); })}
          />
          <RoomUserPowerLevelsSection
            canEdit={canEdit} isActing={busy} powerLevels={levels} userDrafts={{ ...users, ...userEdits }}
            onUserDraftChange={(id, value) => setUserEdits((old) => ({ ...old, [id]: value }))}
            onUserSave={(user) => {
              const value = parsePowerLevelDraft(userEdits[user.user_id] ?? "");
              if (value !== null) void changeUser(user.user_id, value);
            }}
            onUserReset={(id) => void changeUser(id, null)}
          />
        </CollapsibleContent>
      </Collapsible>
      {moderation && (moderation.muted_users.length > 0 || moderation.banned_users.length > 0) && (
        <RoomModerationSection
          actingKey={actingKey} isActing={busy} moderationState={moderation} targetKind={kind}
          onUnmuteUser={(id) => void apply(`moderation:unmute:${id}`, () => kind === "space"
            ? spaceBridge.unmuteSpaceUser(clientId, roomId, id) : roomBridge.unmuteRoomUser(clientId, roomId, id))}
          onUnbanUser={(id) => {
            if (window.confirm(t("roomPeople.unban", { defaultValue: "Allow {{id}} to join again?", id }))) {
              void apply(`moderation:unban:${id}`, () => kind === "space"
                ? spaceBridge.unbanSpaceUser(clientId, roomId, id) : roomBridge.unbanRoomUser(clientId, roomId, id));
            }
          }}
        />
      )}
    </div>
  );
}
