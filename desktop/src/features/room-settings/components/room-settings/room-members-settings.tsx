import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { VList } from "virtua";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useOptionalUserInfoPopover } from "@/components/user-info-popover-trigger";
import type { MemberInfo, RoomModerationMember, RoomPowerLevelState } from "@/core/types";
import { InvitePeopleDialog } from "@/features/invites";
import {
  groupMembersByTag,
  memberEffectivePowerLevel,
  type ResolvedTag,
  type TagContext,
} from "@/features/room-members";
import { writeClipboardText } from "@/lib/clipboard";
import { createMemberSearchIndex } from "@/shared/member-search";
import {
  SettingsPanel,
  SettingsPanelHeading,
  prefersReducedMotion,
} from "@/shared/settings-shell";
import { useRoomPeople } from "../../context/room-people-context";
import {
  canActOnMember,
  canActorBan,
  canActorInvite,
  canActorKick,
  canMuteMember,
  canUnmuteMember,
  isAnnouncementRoom,
  memberDisplayName,
  memberHomeserver,
  memberRoleLabel,
  memberRoleOptions,
  normalizeMembership,
  roleLockReason,
} from "../../model/member-role-options";
import { MemberModerationDialogs } from "./members/member-moderation-dialogs";
import {
  ActiveMemberRow,
  BannedMemberRow,
  InvitedMemberRow,
  MemberGroupHeaderRow,
  MutedMemberRow,
} from "./members/member-rows";
import { MembersBulkBar } from "./members/members-bulk-bar";
import { MembersToolbar, type RoleFilterOption } from "./members/members-toolbar";
import type {
  MemberSortKey,
  ModerationDialogState,
  PeopleSegment,
  RoleChoiceOption,
  RoleFilterKey,
} from "./members/types";
import { useMembersModerationActions } from "./members/use-members-moderation-actions";

const VIRTUALIZE_THRESHOLD = 10;
const SEARCH_SHOW_THRESHOLD = 6;
const ROLE_CONTROLS_THRESHOLD = 10;
const SKELETON_ROWS = [0, 1, 2, 3] as const;

type VirtualRow =
  | { kind: "header"; key: string; tag: ResolvedTag; count: number }
  | { kind: "member"; key: string; member: MemberInfo }
  | { kind: "invited"; key: string; member: MemberInfo }
  | { kind: "muted"; key: string; member: RoomModerationMember }
  | { kind: "banned"; key: string; member: RoomModerationMember };

export interface MembersSettingsProps {
  canInvite: boolean;
  canKick?: boolean;
  pendingAccessRequestCount?: number;
}

function compareByName(left: MemberInfo, right: MemberInfo): number {
  const leftName = memberDisplayName(left).toLowerCase();
  const rightName = memberDisplayName(right).toLowerCase();
  return leftName.localeCompare(rightName) || left.user_id.localeCompare(right.user_id);
}

function compareByHomeserver(left: MemberInfo, right: MemberInfo): number {
  const leftServer = memberHomeserver(left.user_id);
  const rightServer = memberHomeserver(right.user_id);
  return leftServer.localeCompare(rightServer) || compareByName(left, right);
}

function memberForGrouping(
  member: MemberInfo,
  levels: RoomPowerLevelState | null,
  mutedSet: ReadonlySet<string>,
): MemberInfo {
  if (!mutedSet.has(member.user_id)) return member;
  const usersDefault = levels?.defaults.users_default ?? 0;
  const effective = memberEffectivePowerLevel(member, levels);
  if (effective.isCreator || effective.level === null || effective.level >= usersDefault) {
    return member;
  }
  return { ...member, power_level: usersDefault };
}

function groupActiveMembers(
  members: readonly MemberInfo[],
  tagContext: TagContext,
  levels: RoomPowerLevelState | null,
  mutedSet: ReadonlySet<string>,
) {
  const originalById = new Map(members.map((member) => [member.user_id, member]));
  const normalized = members.map((member) => memberForGrouping(member, levels, mutedSet));
  return groupMembersByTag(normalized, tagContext, levels).map((group) => ({
    tag: group.tag,
    members: group.members.map((entry) => originalById.get(entry.user_id) ?? entry),
  }));
}

function buildMemberChoices(
  tagContext: TagContext,
  levels: RoomPowerLevelState | null,
  current: number,
  isMuted: boolean,
): RoleChoiceOption[] {
  if (!levels) return [];
  const targetLevel = isMuted ? null : current;
  return memberRoleOptions(tagContext, levels, targetLevel)
    .filter((option): option is ResolvedTag & { level: number } =>
      option.level !== null && (!isMuted || option.level >= levels.defaults.users_default))
    .map((option) => ({ level: option.level, tag: option }));
}

export function MembersSettings({
  canInvite: initialCanInvite,
  canKick: initialCanKick = false,
  pendingAccessRequestCount = 0,
}: MembersSettingsProps) {
  const { t } = useTranslation();
  const people = useRoomPeople();
  const popover = useOptionalUserInfoPopover();
  const {
    clientId,
    roomId,
    kind,
    name,
    members,
    levels,
    moderation,
    tagContext,
    loading,
    refreshing,
    pendingUserIds,
    reload,
    reloadPeople,
    runMemberAction,
    runBatchAction,
  } = people;

  const [segment, setSegment] = useState<PeopleSegment>("members");
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilterKey>("all");
  const [sortBy, setSortBy] = useState<MemberSortKey>("role");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());

  const searchRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const lastClickedIdRef = useRef<string | null>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const virtualRowUserIdsRef = useRef<string[]>([]);
  const dialogReturnFocusRef = useRef<{ element: HTMLElement | null; userId: string | null } | null>(null);
  const pendingFocusRestoreRef = useRef<{
    removedIds: ReadonlySet<string>;
    orderedIdsBefore: string[];
    anchorIndex: number;
  } | null>(null);

  const registerRowRef = useCallback((userId: string, element: HTMLButtonElement | null) => {
    if (element) {
      rowRefs.current.set(userId, element);
    } else {
      rowRefs.current.delete(userId);
    }
  }, []);

  const snapshotRowOrder = useCallback(() => [...virtualRowUserIdsRef.current], []);

  const recordRemovalForFocus = useCallback((
    removedIds: readonly string[],
    orderedIdsBefore: readonly string[],
  ) => {
    if (removedIds.length === 0) return;
    const removedSet = new Set(removedIds);
    const snapshot = orderedIdsBefore.length > 0
      ? [...orderedIdsBefore]
      : [...virtualRowUserIdsRef.current];
    const firstRemovedIndex = snapshot.findIndex((id) => removedSet.has(id));
    pendingFocusRestoreRef.current = {
      removedIds: removedSet,
      orderedIdsBefore: snapshot,
      anchorIndex: firstRemovedIndex === -1 ? 0 : firstRemovedIndex,
    };
  }, []);

  const joinedMembers = useMemo(
    () => members.filter((member) => normalizeMembership(member) === "Joined"),
    [members],
  );
  const invitedMembers = useMemo(
    () => members.filter((member) => normalizeMembership(member) === "Invited"),
    [members],
  );
  const mutedUsers = useMemo(
    () => moderation?.muted_users ?? [],
    [moderation?.muted_users],
  );
  const bannedUsers = useMemo(
    () => moderation?.banned_users ?? [],
    [moderation?.banned_users],
  );

  useEffect(() => {
    if (segment === "invited" && invitedMembers.length === 0) setSegment("members");
    if (segment === "muted" && mutedUsers.length === 0) setSegment("members");
    if (segment === "banned" && bannedUsers.length === 0) setSegment("members");
  }, [bannedUsers.length, invitedMembers.length, mutedUsers.length, segment]);

  useEffect(() => {
    setSelectedIds(new Set());
    lastClickedIdRef.current = null;
  }, [segment, selectMode]);

  const overrides = useMemo(
    () => new Map(levels?.users.map((user) => [user.user_id, user])),
    [levels],
  );
  const mutedSet = useMemo(
    () => new Set(mutedUsers.map((person) => person.user_id)),
    [mutedUsers],
  );
  const joinedById = useMemo(
    () => new Map(joinedMembers.map((member) => [member.user_id, member])),
    [joinedMembers],
  );
  const existingMemberIds = useMemo(() => {
    const ids = new Set<string>();
    for (const member of joinedMembers) ids.add(member.user_id);
    for (const member of invitedMembers) ids.add(member.user_id);
    return ids;
  }, [invitedMembers, joinedMembers]);
  const bannedUserIds = useMemo(
    () => new Set(bannedUsers.map((member) => member.user_id)),
    [bannedUsers],
  );

  const canInvite = canActorInvite(levels, initialCanInvite);
  const canKick = canActorKick(levels, initialCanKick);
  const canBan = canActorBan(levels, moderation);
  const announcementRoom = isAnnouncementRoom(levels, moderation);
  const viewerIsModerator = Boolean(levels?.can_edit || canKick || canBan || moderation?.can_change_power_levels);

  const captureDialogReturnFocus = useCallback((next: ModerationDialogState) => {
    if (!next) return;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const insidePanel = Boolean(active && panelRef.current?.contains(active));
    const element = insidePanel ? active : null;

    let userId: string | null = null;
    if (
      next.kind === "promote-equal"
      || next.kind === "mute-elevated"
      || next.kind === "kick"
      || next.kind === "unban"
    ) {
      userId = next.member.user_id;
    } else if (next.kind === "ban" || next.kind === "unmute-announcement") {
      userId = next.userId;
    }

    dialogReturnFocusRef.current = { element, userId };
  }, []);

  const actions = useMembersModerationActions({
    clientId,
    roomId,
    kind,
    levels,
    tagContext,
    overrides,
    isAnnouncement: announcementRoom,
    runMemberAction,
    runBatchAction,
    setSelectedIds,
    snapshotRowOrder,
    recordRemovalForFocus,
    onBeforeOpenDialog: captureDialogReturnFocus,
  });

  const me = useMemo(
    () => joinedMembers.find((person) => person.user_id === levels?.current_user_id) ?? null,
    [joinedMembers, levels?.current_user_id],
  );
  const myTag = useMemo(
    () => (me ? memberRoleLabel(me, tagContext, levels) : null),
    [levels, me, tagContext],
  );

  const membersSearchIndex = useMemo(() => createMemberSearchIndex(joinedMembers), [joinedMembers]);
  const invitedSearchIndex = useMemo(() => createMemberSearchIndex(invitedMembers), [invitedMembers]);
  const mutedSearchIndex = useMemo(() => createMemberSearchIndex(mutedUsers), [mutedUsers]);
  const bannedSearchIndex = useMemo(() => createMemberSearchIndex(bannedUsers), [bannedUsers]);

  const trimmedQuery = query.trim();
  const membersSearch = useMemo(() => membersSearchIndex.search(trimmedQuery), [membersSearchIndex, trimmedQuery]);
  const invitedSearch = useMemo(() => invitedSearchIndex.search(trimmedQuery), [invitedSearchIndex, trimmedQuery]);
  const mutedSearch = useMemo(() => mutedSearchIndex.search(trimmedQuery), [mutedSearchIndex, trimmedQuery]);
  const bannedSearch = useMemo(() => bannedSearchIndex.search(trimmedQuery), [bannedSearchIndex, trimmedQuery]);

  const isSearching = trimmedQuery.length > 0 && (
    membersSearch.isFiltering
    || invitedSearch.isFiltering
    || mutedSearch.isFiltering
    || bannedSearch.isFiltering
  );

  const roleFilterOptions = useMemo<RoleFilterOption[]>(() => {
    const groups = groupActiveMembers(joinedMembers, tagContext, levels, mutedSet);
    return groups.map((group) => ({
      key: group.tag.key,
      label: group.tag.name,
      count: group.members.length,
    }));
  }, [joinedMembers, levels, mutedSet, tagContext]);

  const joinedMutedCount = useMemo(
    () => joinedMembers.filter((member) => mutedSet.has(member.user_id)).length,
    [joinedMembers, mutedSet],
  );

  useEffect(() => {
    if (roleFilter === "all") return;
    if (roleFilter === "muted") {
      if (kind === "space" || joinedMutedCount === 0) setRoleFilter("all");
      return;
    }
    if (!roleFilterOptions.some((option) => option.key === roleFilter)) {
      setRoleFilter("all");
    }
  }, [joinedMutedCount, kind, roleFilter, roleFilterOptions]);

  const filteredJoinedMembers = useMemo(() => {
    const base = isSearching ? membersSearch.members : joinedMembers;
    if (roleFilter === "all") return base;
    if (roleFilter === "muted") {
      return base.filter((member) => mutedSet.has(member.user_id));
    }
    return base.filter((member) =>
      memberRoleLabel(memberForGrouping(member, levels, mutedSet), tagContext, levels).key === roleFilter);
  }, [isSearching, joinedMembers, levels, membersSearch.members, mutedSet, roleFilter, tagContext]);

  const visibleInvited = isSearching ? invitedSearch.members : invitedMembers;
  const visibleMuted = isSearching ? mutedSearch.members : mutedUsers;
  const visibleBanned = isSearching ? bannedSearch.members : bannedUsers;

  const virtualRows = useMemo<VirtualRow[]>(() => {
    if (segment === "invited") {
      return visibleInvited.map((member) => ({ kind: "invited", key: `invited:${member.user_id}`, member }));
    }
    if (segment === "muted") {
      return visibleMuted.map((member) => ({ kind: "muted", key: `muted:${member.user_id}`, member }));
    }
    if (segment === "banned") {
      return visibleBanned.map((member) => ({ kind: "banned", key: `banned:${member.user_id}`, member }));
    }

    const useRoleGrouping = sortBy === "role" && roleFilter === "all";
    if (!useRoleGrouping) {
      const sorted = [...filteredJoinedMembers];
      if (!isSearching) {
        if (sortBy === "homeserver") sorted.sort(compareByHomeserver);
        else sorted.sort(compareByName);
      }
      return sorted.map((member) => ({ kind: "member", key: `member:${member.user_id}`, member }));
    }

    const groups = groupActiveMembers(filteredJoinedMembers, tagContext, levels, mutedSet);
    if (isSearching) {
      const rank = new Map(filteredJoinedMembers.map((member, index) => [member.user_id, index]));
      for (const group of groups) {
        group.members.sort((left, right) => (rank.get(left.user_id) ?? 0) - (rank.get(right.user_id) ?? 0));
      }
    }
    const flattened: VirtualRow[] = [];
    for (const group of groups) {
      flattened.push({ kind: "header", key: `header:${group.tag.key}`, tag: group.tag, count: group.members.length });
      for (const member of group.members) {
        flattened.push({ kind: "member", key: `member:${member.user_id}`, member });
      }
    }
    return flattened;
  }, [
    filteredJoinedMembers,
    isSearching,
    levels,
    roleFilter,
    segment,
    sortBy,
    tagContext,
    visibleBanned,
    visibleInvited,
    visibleMuted,
  ]);

  const isMemberActionable = useCallback((member: MemberInfo): boolean => {
    if (!levels || people.membersError) return false;
    const explicit = overrides.get(member.user_id);
    const effective = memberEffectivePowerLevel(member, levels);
    if (effective.isCreator) return false;
    if (!canActOnMember(member, levels, explicit)) return false;
    const canEditRole = levels.can_edit && (explicit?.can_edit ?? true);
    const canMuteThis = canMuteMember({
      member,
      levels,
      moderation,
      explicit,
      kind,
      isMuted: mutedSet.has(member.user_id),
    });
    return Boolean(canEditRole || canMuteThis || canKick || canBan);
  }, [canBan, canKick, kind, levels, moderation, mutedSet, overrides, people.membersError]);

  const isInviteActionable = useCallback((member: MemberInfo): boolean => {
    if (!levels || people.membersError) return false;
    const explicit = overrides.get(member.user_id);
    if (!canActOnMember(member, levels, explicit)) return false;
    return canKick || canBan;
  }, [canBan, canKick, levels, overrides, people.membersError]);

  const visibleActionableIds = useMemo<string[]>(() => {
    if (segment === "members") {
      return virtualRows
        .filter((row): row is Extract<VirtualRow, { kind: "member" }> =>
          row.kind === "member" && isMemberActionable(row.member))
        .map((row) => row.member.user_id);
    }
    if (segment === "invited") {
      return visibleInvited.filter(isInviteActionable).map((member) => member.user_id);
    }
    if (segment === "muted") {
      return visibleMuted.filter((member) => member.can_unmute).map((member) => member.user_id);
    }
    return visibleBanned.filter((member) => member.can_unban).map((member) => member.user_id);
  }, [
    isInviteActionable,
    isMemberActionable,
    segment,
    virtualRows,
    visibleBanned,
    visibleInvited,
    visibleMuted,
  ]);

  const totalActionableInSegment = useMemo(() => {
    if (segment === "members") return joinedMembers.filter(isMemberActionable).length;
    if (segment === "invited") return invitedMembers.filter(isInviteActionable).length;
    if (segment === "muted") return mutedUsers.filter((member) => member.can_unmute).length;
    return bannedUsers.filter((member) => member.can_unban).length;
  }, [bannedUsers, invitedMembers, isInviteActionable, isMemberActionable, joinedMembers, mutedUsers, segment]);

  useEffect(() => {
    if (selectedIds.size === 0) return;
    const allowed = new Set(visibleActionableIds);
    let changed = false;
    const next = new Set<string>();
    for (const id of selectedIds) {
      if (allowed.has(id)) next.add(id);
      else changed = true;
    }
    if (changed) setSelectedIds(next);
  }, [selectedIds, visibleActionableIds]);

  const handleToggleSelect = useCallback((userId: string, shiftKey: boolean) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      const anchor = lastClickedIdRef.current;
      if (shiftKey && anchor && anchor !== userId) {
        const startIndex = visibleActionableIds.indexOf(anchor);
        const endIndex = visibleActionableIds.indexOf(userId);
        if (startIndex !== -1 && endIndex !== -1) {
          const [from, to] = startIndex < endIndex ? [startIndex, endIndex] : [endIndex, startIndex];
          const shouldSelect = !previous.has(userId);
          for (let index = from; index <= to; index += 1) {
            const rangeId = visibleActionableIds[index];
            if (!rangeId) continue;
            if (shouldSelect) next.add(rangeId);
            else next.delete(rangeId);
          }
          lastClickedIdRef.current = userId;
          return next;
        }
      }
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      lastClickedIdRef.current = userId;
      return next;
    });
  }, [visibleActionableIds]);

  const handleCopyMxid = useCallback((userId: string) => {
    void writeClipboardText(userId)
      .then(() => {
        toast.success(t("roomPeople.toast.copiedMxid", { defaultValue: "Copied {{userId}}", userId }));
      })
      .catch(() => {
        toast.error(t("common.errors.copyFailed", {
          defaultValue: "Could not copy to clipboard. Please try again.",
        }));
      });
  }, [t]);

  const handleInspectMember = useCallback((member: MemberInfo, anchorRect: DOMRect) => {
    popover?.open(member.user_id, clientId, anchorRect, {
      roomId,
      kind,
      initialMember: member,
    });
  }, [clientId, kind, popover, roomId]);

  const handleInspectUserId = useCallback((userId: string, anchorRect: DOMRect) => {
    popover?.open(userId, clientId, anchorRect, {
      roomId,
      kind,
      initialMember: joinedById.get(userId) ?? null,
    });
  }, [clientId, joinedById, kind, popover, roomId]);

  useEffect(() => {
    virtualRowUserIdsRef.current = virtualRows
      .map((row) => (row.kind === "header" ? null : row.member.user_id))
      .filter((id): id is string => id !== null);
  }, [virtualRows]);

  const restoreFocusAfterRemoval = useCallback((event: Event) => {
    const pending = pendingFocusRestoreRef.current;
    const returnTarget = dialogReturnFocusRef.current;
    dialogReturnFocusRef.current = null;

    if (!pending) {
      // Dialog was dismissed via Cancel/Escape without removing a row.
      if (returnTarget?.element?.isConnected) {
        event.preventDefault();
        returnTarget.element.focus();
        return;
      }
      if (returnTarget?.userId) {
        const row = panelRef.current?.querySelector<HTMLElement>(
          `[data-user-id="${CSS.escape(returnTarget.userId)}"]`,
        );
        const trigger = row?.querySelector<HTMLButtonElement>('[data-slot="member-actions-trigger"]')
          ?? rowRefs.current.get(returnTarget.userId)
          ?? null;
        if (trigger?.isConnected && !trigger.disabled) {
          event.preventDefault();
          trigger.focus();
        }
      }
      return;
    }
    pendingFocusRestoreRef.current = null;
    event.preventDefault();

    const remaining = pending.orderedIdsBefore.filter((id) => !pending.removedIds.has(id));
    if (remaining.length > 0) {
      const candidateOrder: string[] = [];
      const seen = new Set<string>();
      const pushIndex = (index: number) => {
        if (index < 0 || index >= remaining.length) return;
        const id = remaining[index]!;
        if (!seen.has(id)) {
          seen.add(id);
          candidateOrder.push(id);
        }
      };

      const clampedStart = Math.min(pending.anchorIndex, remaining.length - 1);
      for (let offset = 0; offset < remaining.length; offset += 1) {
        pushIndex(clampedStart + offset);
        pushIndex(clampedStart - 1 - offset);
      }

      for (const candidateId of candidateOrder) {
        const element = rowRefs.current.get(candidateId);
        if (element?.isConnected) {
          element.focus();
          return;
        }
      }
    }

    if (searchRef.current?.isConnected) {
      searchRef.current.focus();
      return;
    }
    const fallbackButton = panelRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)");
    fallbackButton?.focus();
  }, []);

  const handleJumpToAccessRequests = () => {
    const target = document.querySelector<HTMLElement>('[data-settings-section-id="access-requests"]');
    if (!target) return;
    target.scrollIntoView({
      behavior: prefersReducedMotion() ? "instant" : "smooth",
      block: "start",
    });
  };

  const selectedMembers = useMemo(
    () => joinedMembers.filter((member) => selectedIds.has(member.user_id)),
    [joinedMembers, selectedIds],
  );
  const selectedInvites = useMemo(
    () => invitedMembers.filter((member) => selectedIds.has(member.user_id)),
    [invitedMembers, selectedIds],
  );
  const selectedMuted = useMemo(
    () => mutedUsers.filter((member) => selectedIds.has(member.user_id)),
    [mutedUsers, selectedIds],
  );
  const selectedBanned = useMemo(
    () => bannedUsers.filter((member) => selectedIds.has(member.user_id)),
    [bannedUsers, selectedIds],
  );
  const selectedMutableMembers = useMemo(
    () => selectedMembers.filter((member) => canMuteMember({
      member,
      levels,
      moderation,
      explicit: overrides.get(member.user_id),
      kind,
      isMuted: mutedSet.has(member.user_id),
    })),
    [kind, levels, moderation, mutedSet, overrides, selectedMembers],
  );
  const bulkRoleChoices = useMemo<RoleChoiceOption[]>(
    () => buildMemberChoices(tagContext, levels, 0, true),
    [levels, tagContext],
  );

  const crossSegmentHints = useMemo(() => {
    if (!isSearching) return [];
    const hints: Array<{ id: PeopleSegment; label: string; count: number }> = [];
    if (segment !== "members" && membersSearch.members.length > 0) {
      hints.push({
        id: "members",
        label: t("roomPeople.segments.members", { defaultValue: "Members" }),
        count: membersSearch.members.length,
      });
    }
    if (segment !== "invited" && invitedSearch.members.length > 0) {
      hints.push({
        id: "invited",
        label: t("roomPeople.segments.invited", { defaultValue: "Invited" }),
        count: invitedSearch.members.length,
      });
    }
    if (segment !== "muted" && mutedSearch.members.length > 0) {
      hints.push({
        id: "muted",
        label: kind === "space"
          ? t("roomPeople.segments.restricted", { defaultValue: "Restricted" })
          : t("roomPeople.segments.muted", { defaultValue: "Muted" }),
        count: mutedSearch.members.length,
      });
    }
    if (segment !== "banned" && bannedSearch.members.length > 0) {
      hints.push({
        id: "banned",
        label: t("roomPeople.segments.banned", { defaultValue: "Banned" }),
        count: bannedSearch.members.length,
      });
    }
    return hints;
  }, [
    bannedSearch.members.length,
    invitedSearch.members.length,
    isSearching,
    kind,
    membersSearch.members.length,
    mutedSearch.members.length,
    segment,
    t,
  ]);

  const headingTitle = loading && joinedMembers.length === 0
    ? t("roomPeople.headingLoading", { defaultValue: "Members" })
    : t("roomPeople.headingCount", {
        defaultValue: "Members ({{count}})",
        count: joinedMembers.length,
      });

  const metadataParts: string[] = [];
  if (!loading || joinedMembers.length > 0) {
    metadataParts.push(
      t("roomPeople.meta.membersCount", {
        defaultValue_one: "{{count}} member",
        defaultValue_other: "{{count}} members",
        count: joinedMembers.length,
      }),
    );
  }
  if (invitedMembers.length > 0) {
    metadataParts.push(
      t("roomPeople.meta.invitedCount", {
        defaultValue: "{{count}} invited",
        count: invitedMembers.length,
      }),
    );
  }
  if (myTag) {
    metadataParts.push(
      t("roomPeople.meta.yourRole", {
        defaultValue: "Your role: {{role}}",
        role: myTag.name,
      }),
    );
  }
  const headingDescription = metadataParts.length > 0 ? metadataParts.join(" · ") : undefined;
  const inviteButtonLabel = kind === "space"
    ? t("invite.actions.inviteToSpace", { defaultValue: "Invite people" })
    : t("invite.actions.inviteToRoom", { defaultValue: "Invite people" });

  let activeSegmentTotal = joinedMembers.length;
  let activeSegmentShown = filteredJoinedMembers.length;
  if (segment === "invited") {
    activeSegmentTotal = invitedMembers.length;
    activeSegmentShown = visibleInvited.length;
  } else if (segment === "muted") {
    activeSegmentTotal = mutedUsers.length;
    activeSegmentShown = visibleMuted.length;
  } else if (segment === "banned") {
    activeSegmentTotal = bannedUsers.length;
    activeSegmentShown = visibleBanned.length;
  }

  const showSearch = activeSegmentTotal >= SEARCH_SHOW_THRESHOLD
    || trimmedQuery.length > 0
    || roleFilter !== "all";
  const showRoleAndSort = joinedMembers.length >= ROLE_CONTROLS_THRESHOLD
    || roleFilterOptions.length > 1;
  const showSelectToggle = totalActionableInSegment >= 2 || selectMode;

  const problem = actions.error
    ?? people.refreshError
    ?? people.membersError
    ?? people.levelsError
    ?? people.tagsError
    ?? people.moderationError;

  const renderVirtualRow = (row: VirtualRow) => {
    if (row.kind === "header") {
      return <MemberGroupHeaderRow clientId={clientId} tag={row.tag} count={row.count} />;
    }
    if (row.kind === "invited") {
      const member = row.member;
      const explicit = overrides.get(member.user_id);
      const canAct = Boolean(levels && canActOnMember(member, levels, explicit) && !people.membersError);
      return (
        <InvitedMemberRow
          member={member}
          clientId={clientId}
          kind={kind}
          isPending={pendingUserIds.has(member.user_id)}
          canRevoke={canAct && canKick}
          canBanTarget={canAct && canBan}
          highlightQuery={isSearching ? trimmedQuery : ""}
          selectMode={selectMode}
          selected={selectedIds.has(member.user_id)}
          onToggleSelect={handleToggleSelect}
          onInspectProfile={handleInspectMember}
          onCopyMxid={handleCopyMxid}
          onRevokeInvite={(target) => actions.openDialog({ kind: "kick", member: target, isInviteRevoke: true })}
          onBan={(target) => actions.openDialog({
            kind: "ban",
            userId: target.user_id,
            displayName: target.display_name,
            avatarUrl: target.avatar_url,
            isInvite: true,
          })}
          registerRowRef={registerRowRef}
        />
      );
    }
    if (row.kind === "muted") {
      const modMember = row.member;
      const activeMember = joinedById.get(modMember.user_id) ?? null;
      const explicit = overrides.get(modMember.user_id);
      const canAct = Boolean(
        activeMember && levels && canActOnMember(activeMember, levels, explicit) && !people.membersError,
      );
      return (
        <MutedMemberRow
          member={modMember}
          clientId={clientId}
          kind={kind}
          isAnnouncement={announcementRoom}
          isPending={pendingUserIds.has(modMember.user_id)}
          canKickTarget={canAct && canKick}
          canBanTarget={canAct && canBan}
          highlightQuery={isSearching ? trimmedQuery : ""}
          selectMode={selectMode}
          selected={selectedIds.has(modMember.user_id)}
          onToggleSelect={handleToggleSelect}
          onInspectProfile={handleInspectUserId}
          onCopyMxid={handleCopyMxid}
          onUnmute={() => {
            actions.handleUnmuteRequest({
              userId: modMember.user_id,
              displayName: modMember.display_name,
              avatarUrl: modMember.avatar_url,
            });
          }}
          onKick={activeMember ? () => actions.openDialog({ kind: "kick", member: activeMember }) : undefined}
          onBan={activeMember ? () => actions.openDialog({
            kind: "ban",
            userId: modMember.user_id,
            displayName: modMember.display_name,
            avatarUrl: modMember.avatar_url,
          }) : undefined}
          registerRowRef={registerRowRef}
        />
      );
    }
    if (row.kind === "banned") {
      const modMember = row.member;
      return (
        <BannedMemberRow
          member={modMember}
          clientId={clientId}
          isPending={pendingUserIds.has(modMember.user_id)}
          highlightQuery={isSearching ? trimmedQuery : ""}
          selectMode={selectMode}
          selected={selectedIds.has(modMember.user_id)}
          onToggleSelect={handleToggleSelect}
          onInspectProfile={handleInspectUserId}
          onCopyMxid={handleCopyMxid}
          onUnban={(target) => actions.openDialog({ kind: "unban", member: target })}
          registerRowRef={registerRowRef}
        />
      );
    }

    const member = row.member;
    const explicit = overrides.get(member.user_id);
    const effective = memberEffectivePowerLevel(member, levels);
    const current = explicit?.power_level ?? effective.level ?? levels?.defaults.users_default ?? 0;
    const isSelf = member.user_id === levels?.current_user_id;
    const isMuted = mutedSet.has(member.user_id);
    const canAct = Boolean(levels && canActOnMember(member, levels, explicit) && !people.membersError);
    const editable = Boolean(canAct && levels?.can_edit && !effective.isCreator && (explicit?.can_edit ?? true));
    const resolvedTag = memberRoleLabel(member, tagContext, levels);
    const choices = buildMemberChoices(tagContext, levels, current, isMuted);
    const lockReason = roleLockReason(t, member, levels, explicit, kind);
    const canMuteTarget = canMuteMember({
      member,
      levels,
      moderation,
      explicit,
      kind,
      isMuted,
    });
    const canUnmuteTarget = canUnmuteMember({
      member,
      levels,
      moderation,
      explicit,
      kind,
      isMuted,
    });

    return (
      <ActiveMemberRow
        member={member}
        clientId={clientId}
        kind={kind}
        resolvedTag={resolvedTag}
        currentLevel={current}
        isCreator={effective.isCreator}
        isSelf={isSelf}
        isMuted={isMuted}
        isPending={pendingUserIds.has(member.user_id)}
        editable={editable}
        canMute={canMuteTarget}
        canUnmute={canUnmuteTarget}
        canKickTarget={canAct && canKick}
        canBanTarget={canAct && canBan}
        choices={choices}
        lockReason={lockReason}
        showLockTooltip={viewerIsModerator}
        highlightQuery={isSearching ? trimmedQuery : ""}
        selectMode={selectMode}
        selected={selectedIds.has(member.user_id)}
        selectable={isMemberActionable(member)}
        onToggleSelect={handleToggleSelect}
        onInspectProfile={handleInspectMember}
        onCopyMxid={handleCopyMxid}
        onSelectRole={actions.handleSelectRole}
        onMute={actions.handleMuteRequest}
        onUnmute={() => {
          actions.handleUnmuteRequest({
            userId: member.user_id,
            displayName: member.display_name,
            avatarUrl: member.avatar_url,
          });
        }}
        onKick={(target) => actions.openDialog({ kind: "kick", member: target })}
        onBan={(target) => actions.openDialog({
          kind: "ban",
          userId: target.user_id,
          displayName: target.display_name,
          avatarUrl: target.avatar_url,
        })}
        registerRowRef={registerRowRef}
      />
    );
  };

  const isInitialSkeleton = loading && members.length === 0;
  const shouldVirtualize = virtualRows.length > VIRTUALIZE_THRESHOLD;
  const showFooterCount = !isInitialSkeleton
    && (isSearching || roleFilter !== "all" || activeSegmentTotal > VIRTUALIZE_THRESHOLD);

  return (
    <SettingsPanel
      ref={panelRef}
      heading={(
        <SettingsPanelHeading title={headingTitle} description={headingDescription} />
      )}
      action={canInvite ? (
        <Button type="button" size="sm" onClick={() => setInviteOpen(true)}>
          <UserPlus aria-hidden="true" className="size-4" />
          {inviteButtonLabel}
        </Button>
      ) : undefined}
    >
      {pendingAccessRequestCount > 0 && (
        <div
          data-slot="access-requests-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-3.5 py-2 text-sm"
        >
          <span className="text-foreground">
            {t("roomPeople.accessRequestsBanner.text", {
              defaultValue_one: "{{count}} person waiting to join",
              defaultValue_other: "{{count}} people waiting to join",
              count: pendingAccessRequestCount,
            })}
          </span>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto gap-1 px-0 text-xs font-medium"
            onClick={handleJumpToAccessRequests}
          >
            {t("roomPeople.accessRequestsBanner.action", { defaultValue: "Review requests" })}
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      )}

      <MembersToolbar
        kind={kind}
        segment={segment}
        onSegmentChange={setSegment}
        counts={{
          members: joinedMembers.length,
          invited: invitedMembers.length,
          muted: mutedUsers.length,
          banned: bannedUsers.length,
        }}
        query={query}
        onQueryChange={setQuery}
        searchRef={searchRef}
        showSearch={showSearch}
        showRoleAndSort={showRoleAndSort}
        roleFilter={roleFilter}
        onRoleFilterChange={setRoleFilter}
        roleFilterOptions={roleFilterOptions}
        showMutedRoleFilter={kind === "room" && joinedMutedCount > 0}
        joinedMutedCount={joinedMutedCount}
        sortBy={sortBy}
        onSortByChange={setSortBy}
        showSelectToggle={showSelectToggle}
        selectMode={selectMode}
        onToggleSelectMode={() => setSelectMode((current) => !current)}
        refreshing={refreshing}
        loading={loading}
        onRefresh={() => {
          actions.setError(null);
          void reload();
        }}
      />

      {problem && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <span className="min-w-0 wrap-anywhere">{problem}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={refreshing}
            onClick={() => {
              actions.setError(null);
              void reload();
            }}
          >
            {t("common.actions.retry", { defaultValue: "Retry" })}
          </Button>
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-border/70 bg-card">
        {selectMode && (
          <div
            data-slot="members-selection-header"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/40 px-4 py-2 text-xs"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={visibleActionableIds.length === 0}
                onClick={() => setSelectedIds(new Set(visibleActionableIds))}
              >
                {t("roomPeople.select.selectAllShown", {
                  defaultValue: "Select all shown ({{count}})",
                  count: visibleActionableIds.length,
                })}
              </Button>
              {selectedIds.size > 0 && (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setSelectedIds(new Set())}
                >
                  {t("roomPeople.select.clear", { defaultValue: "Clear" })}
                </Button>
              )}
            </div>
            <Button type="button" size="xs" variant="ghost" onClick={() => setSelectMode(false)}>
              {t("roomPeople.select.done", { defaultValue: "Done" })}
            </Button>
          </div>
        )}

        {isInitialSkeleton && (
          <div data-testid="members-loading-skeleton" className="divide-y divide-border/60">
            {SKELETON_ROWS.map((index) => (
              <div key={index} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="flex items-center gap-3">
                  <Skeleton className="size-8 rounded-full" />
                  <div className="space-y-1.5">
                    <Skeleton className="h-3.5 w-32" />
                    <Skeleton className="h-3 w-44" />
                  </div>
                </div>
                <Skeleton className="h-6 w-20 rounded-full" />
              </div>
            ))}
          </div>
        )}

        {!isInitialSkeleton && virtualRows.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-3 px-6 py-10 text-center">
            <p role="status" className="text-sm text-muted-foreground">
              {isSearching
                ? t("roomPeople.noSearchMatches", {
                    defaultValue: "No members match “{{query}}”.",
                    query: trimmedQuery,
                  })
                : t("roomPeople.noMatches", { defaultValue: "No members found." })}
            </p>
            {(isSearching || roleFilter !== "all") && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setQuery("");
                  setRoleFilter("all");
                }}
              >
                {t("roomPeople.clearSearch", { defaultValue: "Clear search" })}
              </Button>
            )}
            {crossSegmentHints.length > 0 && (
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {crossSegmentHints.map((hint) => (
                  <Button
                    key={hint.id}
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => setSegment(hint.id)}
                  >
                    {t("roomPeople.crossSegmentMatch", {
                      defaultValue_one: "{{count}} match in {{segment}} — View",
                      defaultValue_other: "{{count}} matches in {{segment}} — View",
                      count: hint.count,
                      segment: hint.label,
                    })}
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}

        {!isInitialSkeleton && virtualRows.length > 0 && !shouldVirtualize && (
          <ul role="list" className="divide-y divide-border/60">
            {virtualRows.map((row) => (
              <li key={row.key}>{renderVirtualRow(row)}</li>
            ))}
          </ul>
        )}

        {!isInitialSkeleton && virtualRows.length > 0 && shouldVirtualize && (
          <VList
            data={virtualRows}
            data-scroll-instant=""
            style={{ height: "34rem", maxHeight: "56vh", overscrollBehavior: "contain" }}
            className="w-full"
            role="list"
            aria-label={t("roomSettings.tabs.members", { defaultValue: "Members" })}
          >
            {(row, index) => (
              <div
                key={row.key}
                role="listitem"
                className={index > 0 ? "border-t border-border/60" : undefined}
              >
                {renderVirtualRow(row)}
              </div>
            )}
          </VList>
        )}

        {!isInitialSkeleton && virtualRows.length > 0 && crossSegmentHints.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border/60 bg-muted/25 px-4 py-2 text-xs text-muted-foreground">
            <span>{t("roomPeople.alsoMatched", { defaultValue: "Also found:" })}</span>
            {crossSegmentHints.map((hint) => (
              <Button
                key={hint.id}
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setSegment(hint.id)}
              >
                {t("roomPeople.crossSegmentMatch", {
                  defaultValue_one: "{{count}} match in {{segment}} — View",
                  defaultValue_other: "{{count}} matches in {{segment}} — View",
                  count: hint.count,
                  segment: hint.label,
                })}
              </Button>
            ))}
          </div>
        )}

        {showFooterCount && (
          <div className="border-t border-border/60 bg-muted/20 px-4 py-2 text-xs text-muted-foreground tabular-nums">
            {t("roomPeople.showingCount", {
              defaultValue: "Showing {{shown}} of {{total}} members",
              shown: activeSegmentShown,
              total: activeSegmentTotal,
            })}
          </div>
        )}

        {selectMode && (
          <MembersBulkBar
            kind={kind}
            segment={segment}
            selectedCount={selectedIds.size}
            levels={levels}
            overrides={overrides}
            canKick={canKick}
            canBan={canBan}
            bulkRoleChoices={bulkRoleChoices}
            selectedMembers={selectedMembers}
            selectedMutableMembers={selectedMutableMembers}
            selectedInvites={selectedInvites}
            selectedMuted={selectedMuted}
            selectedBanned={selectedBanned}
            onOpenDialog={actions.openDialog}
            onClearSelection={() => setSelectedIds(new Set())}
          />
        )}
      </div>

      <InvitePeopleDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        clientId={clientId}
        roomId={roomId}
        targetLabel={name}
        variant={kind}
        existingMemberIds={existingMemberIds}
        bannedUserIds={bannedUserIds}
        onInvited={async () => {
          await reloadPeople();
        }}
      />

      <MemberModerationDialogs
        dialog={actions.dialog}
        clientId={clientId}
        name={name}
        kind={kind}
        levels={levels}
        isAnnouncement={announcementRoom}
        bulkRoleChoices={bulkRoleChoices}
        pending={actions.dialogPending}
        progress={actions.bulkProgress}
        error={actions.dialogError}
        onClose={actions.closeDialog}
        onConfirmEqualPromotion={actions.handleConfirmEqualPromotion}
        onConfirmMuteElevated={actions.handleConfirmMuteElevated}
        onConfirmUnmuteAnnouncement={actions.handleConfirmUnmuteAnnouncement}
        onConfirmKick={actions.handleConfirmKick}
        onConfirmBan={actions.handleConfirmBan}
        onConfirmUnban={actions.handleConfirmUnban}
        onConfirmBulkRole={actions.handleConfirmBulkRole}
        onConfirmBulkMute={actions.handleConfirmBulkMute}
        onConfirmBulkUnmute={actions.handleConfirmBulkUnmute}
        onConfirmBulkKick={actions.handleConfirmBulkKick}
        onConfirmBulkBan={actions.handleConfirmBulkBan}
        onConfirmBulkUnban={actions.handleConfirmBulkUnban}
        onRestoreFocus={restoreFocusAfterRemoval}
      />
    </SettingsPanel>
  );
}
