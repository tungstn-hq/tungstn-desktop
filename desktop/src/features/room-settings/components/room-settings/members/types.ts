import type { MemberInfo, RoomModerationMember } from "@/core/types";
import type { ResolvedTag } from "@/features/room-members";

export type PeopleSegment = "members" | "invited" | "muted" | "banned";

export type MemberSortKey = "role" | "name" | "homeserver";

export type RoleFilterKey = "all" | "muted" | (string & {});

export interface RoleChoiceOption {
  level: number;
  tag: ResolvedTag;
}

export interface BulkProgressState {
  current: number;
  total: number;
  label: string;
}

export type ModerationDialogState =
  | {
      kind: "promote-equal";
      member: MemberInfo;
      nextLevel: number;
      nextRoleName: string;
    }
  | {
      kind: "mute-elevated";
      member: MemberInfo;
      currentRoleName: string;
    }
  | {
      kind: "unmute-announcement";
      userId: string;
      displayName: string | null;
      avatarUrl: string | null;
    }
  | {
      kind: "kick";
      member: MemberInfo;
      isInviteRevoke?: boolean;
    }
  | {
      kind: "ban";
      userId: string;
      displayName: string | null;
      avatarUrl: string | null;
      isInvite?: boolean;
    }
  | {
      kind: "unban";
      member: RoomModerationMember;
    }
  | {
      kind: "bulk-role";
      members: MemberInfo[];
    }
  | {
      kind: "bulk-mute";
      members: MemberInfo[];
      elevatedCount: number;
    }
  | {
      kind: "bulk-unmute";
      members: RoomModerationMember[];
    }
  | {
      kind: "bulk-kick";
      members: MemberInfo[];
      isInviteRevoke?: boolean;
    }
  | {
      kind: "bulk-ban";
      members: MemberInfo[];
      isInvite?: boolean;
    }
  | {
      kind: "bulk-unban";
      members: RoomModerationMember[];
    }
  | null;
