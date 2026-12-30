import { useEffect, useMemo, useRef, useState } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import * as roomBridge from "@/core/bridge/rooms";
import type { MemberInfo, UserProfile } from "@/core/types";
import { retainEqualValue } from "@/lib/retain-equal-value";
import { localPart } from "@/shared/user-presentation";

const VOICE_PREVIEW_REFRESH_INTERVAL_MS = 30_000;

export interface VoicePreJoinParticipant {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
}

interface UseRoomVoicePreviewParticipantsOptions {
  clientId: string;
  roomId: string;
  members: readonly MemberInfo[];
  myProfile: UserProfile | null;
  enabled: boolean;
  onMissingMember?: () => void;
}

function preferredDisplayName(
  ...candidates: Array<string | null | undefined>
): string | null {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export function resolveVoicePreJoinParticipants(
  participantUserIds: readonly string[],
  members: readonly MemberInfo[],
  myProfile: UserProfile | null,
): VoicePreJoinParticipant[] {
  const memberByUserId = new Map(members.map((member) => [member.user_id, member] as const));
  return participantUserIds.map((userId) => {
    const member = memberByUserId.get(userId) ?? null;
    const isSelf = myProfile?.user_id === userId;
    const displayName = preferredDisplayName(
      member?.display_name,
      isSelf ? myProfile?.display_name : null,
    ) ?? localPart(userId);
    const avatarUrl = member?.avatar_url ?? (isSelf ? (myProfile?.avatar_url ?? null) : null);
    return {
      userId,
      displayName,
      avatarUrl,
    };
  });
}

export function useRoomVoicePreviewParticipants({
  clientId,
  roomId,
  members,
  myProfile,
  enabled,
  onMissingMember,
}: UseRoomVoicePreviewParticipantsOptions): VoicePreJoinParticipant[] {
  const [participantUserIds, setParticipantUserIds] = useState<string[]>([]);
  const requestedMissingRef = useRef<string>("");

  useEffect(() => {
    requestedMissingRef.current = "";
    if (!enabled || !clientId || !roomId) {
      setParticipantUserIds((current) => (current.length === 0 ? current : []));
      return;
    }

    let cancelled = false;
    let inFlight = false;
    let dirty = false;

    const refreshOnce = async () => {
      if (typeof roomBridge.getRoomVoiceParticipants !== "function") return;
      const participants = await roomBridge
        .getRoomVoiceParticipants(clientId, roomId)
        .catch(() => null);
      if (cancelled || participants === null) return;
      const nextIds = Array.from(new Set(participants.map((entry) => entry.user_id)));
      setParticipantUserIds((current) => retainEqualValue(current, nextIds));
    };

    const refresh = async () => {
      if (inFlight) {
        dirty = true;
        return;
      }
      inFlight = true;
      try {
        while (!cancelled) {
          dirty = false;
          await refreshOnce();
          if (!dirty) break;
        }
      } finally {
        inFlight = false;
        dirty = false;
      }
    };

    void refresh();
    const interval = window.setInterval(() => {
      void refresh();
    }, VOICE_PREVIEW_REFRESH_INTERVAL_MS);
    const unlisten = onCoreEvent((event) => {
      switch (event.domain) {
        case "SyncCompleted":
        case "VoipSessionEnded":
          void refresh();
          break;
        case "RoomAdded":
        case "RoomUpdated":
        case "RoomVoiceParticipantsChanged":
          if (event.payload.room_id === roomId) void refresh();
          break;
        case "RoomRemoved":
          if (event.payload.room_id === roomId) {
            setParticipantUserIds((current) => (current.length === 0 ? current : []));
          }
          break;
        default:
          break;
      }
    });

    return () => {
      cancelled = true;
      window.clearInterval(interval);
      unlisten();
    };
  }, [clientId, enabled, roomId]);

  useEffect(() => {
    if (!enabled || !onMissingMember || participantUserIds.length === 0) return;
    const knownUserIds = new Set(members.map((member) => member.user_id));
    if (myProfile?.user_id) knownUserIds.add(myProfile.user_id);
    const missing = participantUserIds.filter((userId) => !knownUserIds.has(userId));
    if (missing.length === 0) return;
    const signature = `${clientId}\u0000${roomId}\u0000${missing.join(",")}`;
    if (requestedMissingRef.current === signature) return;
    requestedMissingRef.current = signature;
    onMissingMember();
  }, [clientId, enabled, members, myProfile?.user_id, onMissingMember, participantUserIds, roomId]);

  return useMemo(
    () => resolveVoicePreJoinParticipants(participantUserIds, members, myProfile),
    [members, myProfile, participantUserIds],
  );
}
