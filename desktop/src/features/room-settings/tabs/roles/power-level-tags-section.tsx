import { useMemo, useRef, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import * as roomBridge from "@/core/bridge/rooms";
import type { PowerLevelTag, PowerLevelTagInput } from "@/core/types";
import {
  ADMIN_POWER_LEVEL,
  MODERATOR_POWER_LEVEL,
  PowerLevelTagIcon,
  builtInIconForLevel,
  memberEffectivePowerLevel,
  untaggedLevelsInUse,
} from "@/features/room-members";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import { useRoomPeople } from "../../context/room-people-context";
import { DeletePowerLevelTagDialog, PowerLevelTagDialog } from "./power-level-tag-dialog";

function toTagInput(tag: PowerLevelTag): PowerLevelTagInput {
  return {
    level: tag.level,
    name: tag.name,
    color: tag.color,
    icon: tag.icon,
  };
}

export function PowerLevelTagsSection() {
  const { t } = useTranslation();
  const { clientId, roomId, levels, members, tags, loading, saving, save } = useRoomPeople();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingTag, setEditingTag] = useState<PowerLevelTag | null>(null);
  const [initialLevel, setInitialLevel] = useState<number | null>(null);
  const [deletingTag, setDeletingTag] = useState<PowerLevelTag | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [sectionError, setSectionError] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const returnFocusLevelRef = useRef<number | null>(null);

  const storedTags = useMemo(
    () => [...(tags?.tags ?? [])].sort((left, right) => right.level - left.level),
    [tags?.tags],
  );
  const canEditTags = Boolean(tags?.can_edit);
  const busy = loading || saving || deleting;

  const joinedMembers = useMemo(
    () => members.filter((member) => (member.membership ?? "Joined") === "Joined"),
    [members],
  );

  const memberCountByLevel = useMemo(() => {
    const counts = new Map<number, number>();
    for (const member of joinedMembers) {
      const effective = memberEffectivePowerLevel(member, levels);
      if (effective.isCreator || effective.level === null) continue;
      counts.set(effective.level, (counts.get(effective.level) ?? 0) + 1);
    }
    return counts;
  }, [joinedMembers, levels]);

  const creatorCount = useMemo(() => {
    if (!levels || levels.creator_user_ids.length === 0) return 0;
    const activeCreatorMembers = joinedMembers.filter(
      (member) => memberEffectivePowerLevel(member, levels).isCreator,
    ).length;
    return Math.max(activeCreatorMembers, levels.creator_user_ids.length);
  }, [joinedMembers, levels]);

  const untaggedLevels = useMemo(
    () => untaggedLevelsInUse(joinedMembers, levels, storedTags),
    [joinedMembers, levels, storedTags],
  );

  const existingLevels = useMemo(
    () => storedTags.map((tag) => tag.level),
    [storedTags],
  );

  const suggestedLevels = useMemo(() => {
    const taggedSet = new Set(existingLevels);
    const candidates = new Set<number>(untaggedLevels.map((entry) => entry.level));
    for (const standard of [ADMIN_POWER_LEVEL, MODERATOR_POWER_LEVEL, levels?.defaults.users_default ?? 0]) {
      if (!taggedSet.has(standard)) candidates.add(standard);
    }
    return [...candidates].sort((left, right) => right - left);
  }, [existingLevels, levels?.defaults.users_default, untaggedLevels]);

  async function saveTagList(nextTags: PowerLevelTagInput[]) {
    setSectionError(null);
    await save(() => roomBridge.setRoomPowerLevelTags(clientId, roomId, nextTags));
  }

  async function handleDialogSubmit(originalLevel: number | null, nextTag: PowerLevelTagInput) {
    const remaining = storedTags
      .filter((entry) => entry.level !== originalLevel && entry.level !== nextTag.level)
      .map(toTagInput);
    returnFocusLevelRef.current = nextTag.level;
    await saveTagList([...remaining, nextTag]);
  }

  async function handleConfirmDelete() {
    if (!deletingTag) return;
    setDeleting(true);
    setSectionError(null);
    try {
      const remaining = storedTags
        .filter((entry) => entry.level !== deletingTag.level)
        .map(toTagInput);
      returnFocusLevelRef.current = deletingTag.level;
      await saveTagList(remaining);
      setDeletingTag(null);
    } catch (cause) {
      setSectionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeleting(false);
    }
  }

  function openAdd(trigger: HTMLElement | null, level: number | null = null) {
    returnFocusRef.current = trigger;
    returnFocusLevelRef.current = level;
    setEditingTag(null);
    setInitialLevel(level);
    setDialogOpen(true);
  }

  function openEdit(trigger: HTMLElement | null, tag: PowerLevelTag) {
    returnFocusRef.current = trigger;
    returnFocusLevelRef.current = tag.level;
    setEditingTag(tag);
    setInitialLevel(tag.level);
    setDialogOpen(true);
  }

  function openDelete(trigger: HTMLElement | null, tag: PowerLevelTag) {
    returnFocusRef.current = trigger;
    returnFocusLevelRef.current = tag.level;
    setDeletingTag(tag);
  }

  function resolveReturnFocus(): HTMLElement | null {
    if (returnFocusRef.current?.isConnected) {
      return returnFocusRef.current;
    }
    const level = returnFocusLevelRef.current;
    if (level !== null && sectionRef.current) {
      const rowButton = sectionRef.current.querySelector<HTMLElement>(
        `[data-role-level="${level}"] button:not(:disabled)`,
      );
      if (rowButton) return rowButton;
    }
    if (addButtonRef.current?.isConnected && !addButtonRef.current.disabled) {
      return addButtonRef.current;
    }
    return sectionRef.current?.querySelector<HTMLElement>("button:not(:disabled)") ?? null;
  }

  return (
    <SettingsPanel
      ref={sectionRef}
      aria-labelledby="role-names-heading"
      heading={(
        <SettingsPanelHeading
          id="role-names-heading"
          title={t("roomSettings.roleNames.title", { defaultValue: "Role names" })}
          description={t("roomSettings.roleNames.description", {
            defaultValue: "Name, color, and decorate power levels without changing permissions.",
          })}
        />
      )}
      action={canEditTags ? (
        <Button
          ref={addButtonRef}
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={(event) => openAdd(event.currentTarget)}
        >
          <Plus className="size-4" aria-hidden="true" />
          {t("roomSettings.roleNames.add", { defaultValue: "Add role name" })}
        </Button>
      ) : undefined}
    >
      {!canEditTags && (
        <p className="text-sm text-muted-foreground">
          {t("roomSettings.roleNames.readOnly", {
            defaultValue: "You can view role names, but you need permission to edit them.",
          })}
        </p>
      )}

      {tags?.source === "Msc3949" && (
        <p role="status" className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          {t("roomSettings.roleNames.mscSourceNotice", {
            defaultValue:
              "Loaded from m.room.power_level_tags (MSC3949). Saving writes Cinny’s format (in.cinny.room.power_level_tags).",
          })}
        </p>
      )}

      {sectionError && (
        <p role="alert" className="text-sm text-destructive">{sectionError}</p>
      )}

      <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70 bg-card">
        {creatorCount > 0 && (
          <li className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <PowerLevelTagIcon builtInIcon="crown" showBuiltInFallback className="size-4 text-muted-foreground" />
              <span className="truncate text-sm font-medium">
                {t("roomSettings.members.roles.creator", { defaultValue: "Creator" })}
              </span>
              <span className="text-xs text-muted-foreground">
                {t("roomSettings.roleNames.creatorReadOnly", { defaultValue: "Unlimited · Read-only" })}
              </span>
            </div>
            <span className="text-xs text-muted-foreground tabular-nums">
              {t("roomSettings.roleNames.memberCount", {
                defaultValue_one: "{{count}} member",
                defaultValue_other: "{{count}} members",
                count: creatorCount,
              })}
            </span>
          </li>
        )}

        {storedTags.map((tag) => {
          const count = memberCountByLevel.get(tag.level) ?? 0;
          return (
            <li
              key={tag.level}
              data-role-level={tag.level}
              className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <PowerLevelTagIcon
                  clientId={clientId}
                  icon={tag.icon}
                  builtInIcon={builtInIconForLevel(tag.level)}
                  showBuiltInFallback
                  className="size-4 text-muted-foreground"
                />
                <span className="truncate text-sm font-medium">{tag.name}</span>
                {tag.color && (
                  <span
                    aria-label={tag.color}
                    title={tag.color}
                    className="inline-block size-3 shrink-0 rounded-full border border-border"
                    style={{ backgroundColor: tag.color }}
                  />
                )}
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t("roomSettings.members.roles.level", { defaultValue: "Level {{level}}", level: tag.level })}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t("roomSettings.roleNames.memberCount", {
                    defaultValue_one: "{{count}} member",
                    defaultValue_other: "{{count}} members",
                    count,
                  })}
                </span>
                {canEditTags && (
                  <>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={busy}
                      aria-label={t("roomSettings.roleNames.editRow", {
                        defaultValue: "Edit {{name}}",
                        name: tag.name,
                      })}
                      onClick={(event) => openEdit(event.currentTarget, tag)}
                    >
                      <Pencil className="size-4" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="destructive-ghost"
                      disabled={busy}
                      aria-label={t("roomSettings.roleNames.deleteRow", {
                        defaultValue: "Delete {{name}}",
                        name: tag.name,
                      })}
                      onClick={(event) => openDelete(event.currentTarget, tag)}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </>
                )}
              </div>
            </li>
          );
        })}

        {untaggedLevels.map((entry) => (
          <li
            key={`untagged:${entry.level}`}
            data-role-level={entry.level}
            className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <PowerLevelTagIcon
                builtInIcon={builtInIconForLevel(entry.level)}
                showBuiltInFallback
                className="size-4 text-muted-foreground"
              />
              <span className="truncate text-sm font-medium">
                {t("roomSettings.members.roles.level", { defaultValue: "Level {{level}}", level: entry.level })}
              </span>
              <span className="text-xs text-muted-foreground">
                {t("roomSettings.roleNames.untagged", { defaultValue: "Untagged" })}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground tabular-nums">
                {t("roomSettings.roleNames.memberCount", {
                  defaultValue_one: "{{count}} member",
                  defaultValue_other: "{{count}} members",
                  count: entry.memberCount,
                })}
              </span>
              {canEditTags && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={(event) => openAdd(event.currentTarget, entry.level)}
                >
                  {t("roomSettings.roleNames.nameThisLevel", { defaultValue: "Name this level" })}
                </Button>
              )}
            </div>
          </li>
        ))}

        {creatorCount === 0 && storedTags.length === 0 && untaggedLevels.length === 0 && (
          <li className="px-3 py-3 text-sm text-muted-foreground">
            {t("roomSettings.roleNames.empty", { defaultValue: "No custom role names yet." })}
          </li>
        )}
      </ul>

      <PowerLevelTagDialog
        open={dialogOpen}
        clientId={clientId}
        roomId={roomId}
        editingTag={editingTag}
        initialLevel={initialLevel}
        existingLevels={existingLevels}
        suggestedLevels={suggestedLevels}
        resolveReturnFocus={resolveReturnFocus}
        onOpenChange={setDialogOpen}
        onSubmit={handleDialogSubmit}
      />

      <DeletePowerLevelTagDialog
        tag={deletingTag}
        pending={deleting}
        resolveReturnFocus={resolveReturnFocus}
        onOpenChange={(open) => { if (!open) setDeletingTag(null); }}
        onConfirm={handleConfirmDelete}
      />
    </SettingsPanel>
  );
}
