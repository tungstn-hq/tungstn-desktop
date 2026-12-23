import { useMemo, useRef, useState, type ReactNode } from "react";
import { Ban, RefreshCw, Search, UserPlus, Volume2, VolumeX } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import type { MemberInfo } from "@/core/types";
import { InvitePeopleDialog } from "@/features/invites";
import {
  PowerLevelTagIcon,
  memberEffectivePowerLevel,
} from "@/features/room-members";
import { useRoomPeople } from "../../context/room-people-context";
import { canActOnMember, memberRoleLabel, memberRoleOptions } from "../../model/member-role-options";
import { RoleChoiceDialog } from "../../tabs/roles/role-choice-dialog";

export function MembersSettings({ canInvite: initialCanInvite, children }: { canInvite: boolean; children?: ReactNode }) {
  const { t } = useTranslation();
  const people = useRoomPeople();
  const { clientId, roomId, kind, name, members, levels, moderation, tagContext, loading, saving, reload, save } = people;
  const [query, setQuery] = useState("");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const term = query.trim().toLowerCase();
  const visible = useMemo(() => members.filter((person) =>
    person.user_id.toLowerCase().includes(term) || person.display_name?.toLowerCase().includes(term),
  ).sort((a, b) => (a.display_name || a.user_id).localeCompare(b.display_name || b.user_id)
    || a.user_id.localeCompare(b.user_id)), [members, term]);
  const overrides = useMemo(() => new Map(levels?.users.map((user) => [user.user_id, user])), [levels]);
  const muted = useMemo(() => new Set(moderation?.muted_users.map((person) => person.user_id)), [moderation]);
  const me = members.find((person) => person.user_id === levels?.current_user_id);
  const myTag = me ? memberRoleLabel(me, tagContext, levels) : null;
  const canInvite = levels ? (levels.current_user_power_level ?? Infinity) >= levels.defaults.invite : initialCanInvite;
  const busy = loading || saving;
  const problem = error ?? people.refreshError ?? people.membersError ?? people.levelsError ?? people.tagsError ?? people.moderationError;

  async function moderate(member: MemberInfo, action: "mute" | "unmute" | "ban") {
    const person = member.display_name || member.user_id;
    let reason: string | null = null;
    if (action === "ban") {
      reason = window.prompt(t("roomPeople.banReason", {
        defaultValue: "Ban {{person}} from {{name}}? You can enter a reason.", person, name,
      }));
      if (reason === null) return;
    }
    setError(null);
    try {
      await save(() => {
        if (action === "ban") {
          const ban = kind === "room" ? roomBridge.banRoomUser : spaceBridge.banSpaceUser;
          return ban(clientId, roomId, member.user_id, reason?.trim() || null);
        }
        const mute = kind === "room" ? roomBridge.muteRoomUser : spaceBridge.muteSpaceUser;
        const unmute = kind === "room" ? roomBridge.unmuteRoomUser : spaceBridge.unmuteSpaceUser;
        return (action === "mute" ? mute : unmute)(clientId, roomId, member.user_id);
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  return (
    <div className="space-y-5">
      {myTag && <p className="text-sm font-medium">{t("roomPeople.yourRole", {
        defaultValue: "Your role is {{role}}.", role: myTag.name,
      })}</p>}
      {levels && !levels.can_edit && <p className="text-sm text-muted-foreground">
        {t("roomPeople.membersReadOnly", { defaultValue: "Your role lets you view members. You need permission to manage roles before you can change someone’s role." })}
      </p>}
      <div className="flex flex-wrap items-center gap-2">
        <label className="relative min-w-0 flex-1 basis-48">
          <span className="sr-only">{t("roomPeople.find", { defaultValue: "Find a member" })}</span>
          <Search aria-hidden="true" className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
          <Input ref={searchRef} type="search" className="pl-9" value={query} onChange={(event) => setQuery(event.target.value)}
            placeholder={t("roomPeople.search", { defaultValue: "Search by name or Matrix ID" })} />
        </label>
        <Button variant="ghost" size="icon" disabled={busy} onClick={() => { setError(null); void reload(); }}
          aria-label={t("roomPeople.refresh", { defaultValue: "Refresh members and permissions" })}
          title={t("roomPeople.refresh", { defaultValue: "Refresh members and permissions" })}>
          <RefreshCw className="size-4" />
        </Button>
        {canInvite && <Button onClick={() => setInviteOpen(true)}>
          <UserPlus className="size-4" />{t("invite.actions.spaceInvite", { defaultValue: "Invite people" })}
        </Button>}
      </div>

      <InvitePeopleDialog open={inviteOpen} onOpenChange={setInviteOpen} clientId={clientId}
        roomId={roomId} targetLabel={name} variant={kind} />
      {children}
      {problem && <p role="alert" className="wrap-anywhere text-sm text-destructive">{problem}</p>}
      {loading && members.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">{t("roomSettings.members.loading", { defaultValue: "Loading members..." })}</p>
      )}
      {!loading && !people.membersError && visible.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">{t("roomPeople.noMatches", { defaultValue: "No members found." })}</p>
      )}
      <ul className="space-y-1">
        {visible.map((member) => {
          const person = member.display_name || member.user_id;
          const explicit = overrides.get(member.user_id);
          const effective = memberEffectivePowerLevel(member, levels);
          const current = explicit?.power_level ?? effective.level ?? levels?.defaults.users_default ?? 0;
          const canAct = levels && canActOnMember(member, levels, explicit);
          const editable = Boolean(
            canAct && levels?.can_edit && !effective.isCreator && (explicit?.can_edit ?? true) && !people.membersError,
          );
          const isMuted = muted.has(member.user_id);
          const resolvedTag = memberRoleLabel(member, tagContext, levels);
          const currentLabel = !effective.isCreator && resolvedTag.level !== current
            ? t("roomPeople.customRole", {
              defaultValue: "{{role}} (level {{level}})",
              role: resolvedTag.name,
              level: current,
            })
            : resolvedTag.name;
          const choices = levels
            ? memberRoleOptions(tagContext, levels, current)
              .filter((option): option is typeof option & { level: number } => option.level !== null)
              .map((option) => ({
                value: option.level,
                label: option.name,
                color: option.color,
                icon: (
                  <PowerLevelTagIcon
                    clientId={clientId}
                    tag={option}
                    showBuiltInFallback
                    className="size-4"
                  />
                ),
              }))
            : [];

          return (
            <li key={member.user_id} className="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0 flex-1 basis-40">
                <p className="wrap-anywhere text-sm font-medium">{person}</p>
                {member.display_name && member.display_name !== member.user_id && (
                  <p className="wrap-anywhere text-xs text-muted-foreground">{member.user_id}</p>
                )}
                <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                  <PowerLevelTagIcon
                    clientId={clientId}
                    tag={resolvedTag}
                    showBuiltInFallback
                    className="size-3.5"
                  />
                  <span>{currentLabel}</span>
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {editable && choices.some((choice) => choice.value !== current) && (
                  <RoleChoiceDialog
                    trigger={t("roomPeople.changeRole", { defaultValue: "Change role" })}
                    title={t("roomPeople.changePerson", { defaultValue: "Change role for {{person}}", person })}
                    description={t("roomPeople.roleScope", {
                      defaultValue: "This changes the role of {{id}} in {{name}} only.", id: member.user_id, name,
                    })}
                    current={current}
                    currentLabel={currentLabel}
                    choices={choices}
                    disabled={busy}
                    fallbackFocus={searchRef}
                    applyLabel={t("roomPeople.applyRole", { defaultValue: "Apply role" })}
                    warningForValue={(selectedLevel) => {
                      if (
                        levels
                        && !levels.current_user_is_creator
                        && levels.current_user_power_level !== null
                        && selectedLevel === levels.current_user_power_level
                      ) {
                        const selectedChoice = choices.find((choice) => choice.value === selectedLevel);
                        return t("roomPeople.promoteEqualWarning", {
                          defaultValue:
                            "Giving {{person}} the {{role}} role matches your own power level. You will not be able to lower their role or remove them afterward.",
                          person,
                          role: selectedChoice?.label ?? String(selectedLevel),
                        });
                      }
                      return null;
                    }}
                    onApply={async (level) => {
                      await save(() => roomBridge.setRoomUserPowerLevel(clientId, roomId, member.user_id, level));
                    }}
                  />
                )}
                {canAct && moderation?.can_change_power_levels && (explicit?.can_edit ?? true) && (
                  <Button size="icon" variant="ghost" disabled={busy || !!people.membersError}
                    aria-label={isMuted
                      ? t("roomPeople.unmute", { defaultValue: "Unmute {{person}}", person })
                      : t("roomPeople.mute", { defaultValue: "Mute {{person}}", person })}
                    onClick={() => void moderate(member, isMuted ? "unmute" : "mute")}>
                    {isMuted ? <Volume2 className="size-4" /> : <VolumeX className="size-4" />}
                  </Button>
                )}
                {canAct && moderation?.can_ban_users && (
                  <Button size="icon" variant="destructive-ghost" disabled={busy || !!people.membersError}
                    aria-label={t("roomPeople.ban", { defaultValue: "Ban {{person}}", person })}
                    onClick={() => void moderate(member, "ban")}><Ban className="size-4" /></Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
