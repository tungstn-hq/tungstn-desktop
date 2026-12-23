/**
 * Room member list sidebar.
 *
 * Members are grouped by their resolved power-level tag (Creators first, then
 * descending numeric tiers) and sorted alphabetically within each group.
 */

import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { VList, type VListHandle } from "virtua";
import { SearchField } from "@/components/search-field";
import { onCoreEvent } from "@/core/bridge/events";
import * as profileBridge from "@/core/bridge/profile";
import * as roomBridge from "@/core/bridge/rooms";
import type { MemberInfo, Permissions } from "@/core/types";
import {
  actorFromPowerLevels,
  assignableTags,
  canActorManageTarget,
  groupMembersByTag,
  memberEffectivePowerLevel,
  useParticipantRoleChanges,
  useRoomPowerLevelTags,
  type ParticipantRoleChangeContext,
  type ResolvedTag,
} from "@/features/room-members";
import { sidebarVirtualizedItemGapClassName } from "@/components/ui/sidebar-item-styles";
import { cn } from "@/lib/utils";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { userIdFromClientId } from "@/shared/user-presentation";
import { createMemberSearchIndex } from "./member-list-search";
import {
  MemberRow,
  MemberSectionRow,
  type MemberListDensity,
} from "./member-list-sections";

type MemberListRow =
  | { kind: "section"; key: string; tag: ResolvedTag; count: number }
  | { kind: "member"; key: string; member: MemberInfo };

const MEMBER_LIST_ITEM_SIZE: Record<MemberListDensity, number> = {
  compact: 30,
  default: 38,
};

const MEMBER_LIST_BUFFER_SIZE: Record<MemberListDensity, number> = {
  compact: 360,
  default: 520,
};
const COMPACT_MEMBER_LIST_VERTICAL_PADDING_PX = 12;

function compactMemberListHeight(rowCount: number): CSSProperties {
  if (rowCount === 0) return { height: 0 };
  return {
    height: rowCount * MEMBER_LIST_ITEM_SIZE.compact + COMPACT_MEMBER_LIST_VERTICAL_PADDING_PX,
  };
}

export interface MemberListProps {
  clientId: string;
  roomId: string;
  className?: string;
  density?: MemberListDensity;
}

export function MemberList({
  clientId,
  roomId,
  className,
  density = "default",
}: MemberListProps) {
  const { t } = useTranslation();
  const { ctx, members, powerLevels, loading, applyOptimisticLevelChange } = useRoomPowerLevelTags(
    clientId,
    roomId,
  );
  const [permissions, setPermissions] = useState<Permissions | null>(null);
  const [ownUserId, setOwnUserId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchActivated, setSearchActivated] = useState(false);
  const listRef = useRef<VListHandle | null>(null);
  const memberCardBackgroundsPref = usePreference<boolean>(
    preferenceKeys.showMemberCardBackgrounds,
    true,
  );
  // Fail-closed while preferences hydrate and always disabled in compact density.
  const showMemberCardBackgrounds =
    density === "default"
    && !memberCardBackgroundsPref.isLoading
    && memberCardBackgroundsPref.value === true;

  useEffect(() => {
    let cancelled = false;
    setPermissions(null);
    setOwnUserId(userIdFromClientId(clientId));
    setSearchQuery("");
    setSearchActivated(false);

    const loadPermissions = () => {
      roomBridge
        .getRoomPermissions(clientId, roomId)
        .then((nextPermissions) => {
          if (!cancelled) setPermissions(nextPermissions);
        })
        .catch(() => {
          if (!cancelled) setPermissions(null);
        });
    };

    loadPermissions();

    profileBridge
      .getMyProfile(clientId)
      .then((profile) => {
        if (!cancelled) setOwnUserId(profile.user_id);
      })
      .catch(() => {
        if (!cancelled) setOwnUserId(userIdFromClientId(clientId));
      });

    const unsubscribe = onCoreEvent((event) => {
      if (
        event.domain === "ResyncNeeded"
        || (
          event.domain === "RoomUpdated"
          && event.payload.client_id === clientId
          && event.payload.room_id === roomId
        )
      ) {
        loadPermissions();
      }
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [clientId, roomId]);

  const handleRoleChange = useCallback(
    (client: string, room: string, userId: string, nextLevel: number) => {
      if (client !== clientId || room !== roomId) return;
      applyOptimisticLevelChange(userId, nextLevel);
    },
    [applyOptimisticLevelChange, clientId, roomId],
  );
  useParticipantRoleChanges(handleRoleChange);

  const actor = useMemo(() => {
    if (powerLevels) return actorFromPowerLevels(powerLevels);
    return null;
  }, [powerLevels]);

  const roleChangeByUserId = useMemo(() => {
    const map = new Map<string, ParticipantRoleChangeContext>();
    if (!permissions?.can_change_roles || !actor) return map;
    for (const member of members) {
      const target = memberEffectivePowerLevel(member, powerLevels);
      if (target.level === null) continue;
      if (!canActorManageTarget({ userId: member.user_id, ...target }, actor)) {
        continue;
      }
      const options = assignableTags(ctx, actor, target.level);
      if (options.length === 0) continue;
      map.set(member.user_id, {
        roomId,
        currentLevel: target.level,
        actorLevel: actor.level,
        actorIsCreator: actor.isCreator,
        options,
      });
    }
    return map;
  }, [actor, ctx, members, permissions?.can_change_roles, powerLevels, roomId]);

  const handleSearchQueryChange = useCallback((nextValue: string) => {
    if (nextValue.trim().length > 0) {
      setSearchActivated(true);
    }
    setSearchQuery(nextValue);
    listRef.current?.scrollTo?.(0);
  }, []);

  const memberSearchIndex = useMemo(() => {
    if (!searchActivated) return null;
    return createMemberSearchIndex(members);
  }, [members, searchActivated]);

  const { filteredMembers, isSearchFiltering } = useMemo(() => {
    if (!memberSearchIndex || searchQuery.trim().length === 0) {
      return { filteredMembers: members, isSearchFiltering: false };
    }
    const outcome = memberSearchIndex.search(searchQuery);
    if (!outcome.isFiltering) {
      return { filteredMembers: members, isSearchFiltering: false };
    }
    return {
      filteredMembers: outcome.members,
      isSearchFiltering: true,
    };
  }, [memberSearchIndex, members, searchQuery]);

  const rows = useMemo<MemberListRow[]>(() => {
    const groups = groupMembersByTag(filteredMembers, ctx, powerLevels);
    if (isSearchFiltering) {
      const rankByUserId = new Map(
        filteredMembers.map((member, index) => [member.user_id, index]),
      );
      for (const group of groups) {
        group.members.sort(
          (left, right) =>
            (rankByUserId.get(left.user_id) ?? 0) - (rankByUserId.get(right.user_id) ?? 0),
        );
      }
    }
    const nextRows: MemberListRow[] = [];
    for (const group of groups) {
      nextRows.push({
        kind: "section",
        key: `category:${group.tag.key}`,
        tag: group.tag,
        count: group.members.length,
      });
      for (const member of group.members) {
        nextRows.push({
          kind: "member",
          key: `member:${member.user_id}`,
          member,
        });
      }
    }
    return nextRows;
  }, [ctx, filteredMembers, isSearchFiltering, powerLevels]);

  const compact = density === "compact";
  const highlightQuery = isSearchFiltering ? searchQuery : "";
  const showNoMatches = !loading && isSearchFiltering && rows.length === 0;
  const listStyle = compact ? compactMemberListHeight(rows.length) : undefined;
  let listClassName = "flex-1 pb-2 pt-1";
  if (compact) {
    listClassName = rows.length > 0
      ? "max-h-[calc(var(--panel-size,34vh)-3.75rem)] flex-auto py-1.5"
      : "h-0 overflow-hidden py-0";
  }

  const emptyStateClassName = compact ? "py-4" : "flex-1 py-8";
  let listContent = (
    <VList
      ref={listRef}
      data={rows}
      itemSize={MEMBER_LIST_ITEM_SIZE[density]}
      bufferSize={MEMBER_LIST_BUFFER_SIZE[density]}
      style={listStyle}
      className={cn(
        "box-border w-full min-h-0 px-2 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted",
        listClassName,
      )}
      role="list"
      aria-label={t("timeline.chat.members", { defaultValue: "Members" })}
    >
      {(row, index) => {
        const rowClassName = index < rows.length - 1 ? sidebarVirtualizedItemGapClassName : undefined;
        const rowBody = row.kind === "section" ? (
          <MemberSectionRow
            clientId={clientId}
            tag={row.tag}
            count={row.count}
            density={density}
          />
        ) : (
          <MemberRow
            member={row.member}
            clientId={clientId}
            roomId={roomId}
            density={density}
            highlightQuery={highlightQuery}
            roleChange={roleChangeByUserId.get(row.member.user_id)}
            ownUserId={ownUserId}
            showMemberCardBackgrounds={showMemberCardBackgrounds}
          />
        );
        return (
          <div
            key={row.key}
            role="listitem"
            data-slot="member-list-row"
            className={rowClassName}
          >
            {rowBody}
          </div>
        );
      }}
    </VList>
  );
  if (showNoMatches) {
    listContent = (
      <p
        role="status"
        data-slot="member-list-empty"
        className={cn(
          "px-4 text-center text-xs text-muted-foreground",
          emptyStateClassName,
        )}
      >
        {t("timeline.members.search.noResults", { defaultValue: "No matching members." })}
      </p>
    );
  }

  return (
    <aside className={cn("flex w-60 shrink-0 flex-col border-l border-border bg-card", className)}>
      <SearchField
        value={searchQuery}
        onValueChange={handleSearchQueryChange}
        onFocus={() => setSearchActivated(true)}
        label={t("timeline.members.search.label", { defaultValue: "Search members" })}
        clearLabel={t("timeline.members.search.clear", { defaultValue: "Clear member search" })}
        clearButtonVariant="sidebar"
        isActive={isSearchFiltering}
        className={compact ? "h-7" : undefined}
        containerClassName={compact ? "mx-2 mb-1 shrink-0" : "mx-2 mb-1 mt-2 shrink-0"}
      />
      {listContent}
    </aside>
  );
}
