import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import * as roomBridge from "@/core/bridge/rooms";
import { RoomType, type RoomPowerLevelState } from "@/core/types";
import { resolveExactTag, type TagContext } from "@/features/room-members";
import { useRoomPeople } from "../../context/room-people-context";
import { buildRoomPowerLevelDefaultsPatch, defaultsToDraft } from "../../model/room-power-levels";
import { RoleChoiceDialog } from "./role-choice-dialog";

function audience(t: TFunction, level: number, memberLevel: number, tagContext: TagContext) {
  const exactTag = tagContext.tags.find((tag) => tag.level === level);
  if (exactTag) {
    return t("roomPeople.audience.named", {
      defaultValue: "{{role}} and above",
      role: exactTag.name,
    });
  }
  if (level === memberLevel) {
    return memberLevel === 0
      ? t("roomPeople.audience.members", { defaultValue: "Members and above" })
      : t("roomPeople.audience.default", { defaultValue: "Default role and above (level {{level}})", level });
  }
  if (level === 50 && memberLevel < 50) return t("roomPeople.audience.moderators", { defaultValue: "Moderators and above" });
  if (level === 100 && memberLevel < 100) return t("roomPeople.audience.admins", { defaultValue: "Administrators and above" });
  return t("roomPeople.audience.custom", { defaultValue: "People with level {{level}} or higher", level });
}

interface PermissionRule {
  question: string;
  event?: string;
}

export function RoomPermissionRules({ levels }: { levels: RoomPowerLevelState }) {
  const { t } = useTranslation();
  const { clientId, roomId, kind, roomType, isDirect, name, tagContext, loading, saving, save } = useRoomPeople();
  const showJoinVoiceRule = kind === "room" && (roomType === RoomType.VoipRoom || Boolean(isDirect));
  const rules: PermissionRule[] = [
    { question: t("roomPeople.rules.invite", { defaultValue: "Who can invite people?" }) },
    { event: "m.room.topic", question: t("roomPeople.rules.topic", { defaultValue: "Who can edit the topic?" }) },
    kind === "space"
      ? { event: "m.space.child", question: t("roomPeople.rules.children", { defaultValue: "Who can add or remove rooms and subspaces?" }) }
      : { event: "m.room.pinned_events", question: t("roomPeople.rules.pins", { defaultValue: "Who can pin messages?" }) },
    ...(showJoinVoiceRule
      ? [{
          event: "org.matrix.msc3401.call.member",
          question: t("roomPeople.rules.joinVoice", { defaultValue: "Who can join voice calls?" }),
        }]
      : []),
  ];
  const mine = levels.current_user_power_level ?? Infinity;
  const memberLevel = levels.defaults.users_default;
  const candidateLevels = [
    ...new Set([
      memberLevel,
      50,
      100,
      ...tagContext.tags.map((tag) => tag.level),
    ]),
  ].sort((left, right) => left - right);

  const choices = candidateLevels
    .filter((value) => levels.current_user_is_creator || value <= mine)
    .map((value) => ({
      value,
      label: audience(t, value, memberLevel, tagContext),
      color: resolveExactTag(value, tagContext).color,
    }));
  const levelForEvent = (type: string) =>
    levels.events.find((event) => event.event_type === type)?.power_level ?? levels.defaults.state_default;

  async function change(rule: PermissionRule, value: number) {
    if (rule.event) {
      const event = rule.event;
      await save(() => roomBridge.setRoomEventPowerLevel(clientId, roomId, event, value));
    } else {
      const patch = buildRoomPowerLevelDefaultsPatch(levels.defaults, { ...defaultsToDraft(levels.defaults), invite: String(value) });
      if (patch) await save(() => roomBridge.updateRoomPowerLevelDefaults(clientId, roomId, patch));
    }
  }

  return (
    <div className="space-y-4">
      {!levels.can_edit && <p className="text-sm text-muted-foreground">{t("roomPeople.rules.readOnly", {
        defaultValue: "You can view these permissions. Who can change them? {{audience}}.",
        audience: audience(t, levelForEvent("m.room.power_levels"), memberLevel, tagContext),
      })}</p>}
      <ul className="space-y-2">
        {rules.map((rule) => {
          const current = rule.event ? levelForEvent(rule.event) : levels.defaults.invite;
          const currentLabel = audience(t, current, memberLevel, tagContext);
          return (
            <li key={rule.event ?? "invite"} className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-2.5">
              <div className="min-w-0 flex-1 basis-56">
                <h4 className="text-base font-semibold">{rule.question}</h4>
                <p className="mt-1 text-sm">{currentLabel}</p>
                <p className="text-xs text-muted-foreground">{mine >= current
                  ? t("roomPeople.rules.allowed", { defaultValue: "You have this permission." })
                  : t("roomPeople.rules.restricted", { defaultValue: "Your role does not have this permission." })}</p>
              </div>
              {levels.can_edit && mine >= current && choices.some((choice) => choice.value !== current) && (
                <RoleChoiceDialog
                  trigger={t("roomPeople.rules.change", { defaultValue: "Change permission" })}
                  triggerLabel={t("roomPeople.rules.editQuestion", { defaultValue: "Change permission. {{question}}", question: rule.question })}
                  title={rule.question}
                  description={kind === "space"
                    ? t("roomPeople.rules.spaceScope", { defaultValue: "Choose the minimum role for everyone in {{name}}. Rooms in this space have their own permissions.", name })
                    : t("roomPeople.rules.roomScope", { defaultValue: "Choose the minimum role for everyone in {{name}}.", name })}
                  current={current} currentLabel={currentLabel} choices={choices} disabled={loading || saving}
                  applyLabel={t("roomPeople.rules.apply", { defaultValue: "Apply permission" })}
                  onApply={(value) => change(rule, value)}
                />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
