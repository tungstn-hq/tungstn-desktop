import { useEffect, useMemo, useState } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import { getRoomMembers, getRoomVoiceParticipants } from "@/core/bridge/rooms";
import {
  RoomType,
  type MemberInfo,
  type RoomSummary,
  type UserProfile,
} from "@/core/types";
import {
  matchesMatrixUserIdentity,
  selectResolvedParticipantIdentities,
} from "@/shared/matrix-participant-identity";
import { retainEqualValue } from "@/lib/retain-equal-value";
import {
  deriveVoiceSidebarParticipants,
  selectVoiceParticipantsState,
  type VoiceParticipantSession,
  type VoiceParticipantsState,
  type VoiceSidebarLiveMediaKind,
  type VoiceSidebarParticipant,
} from "./voice-participant-model";

const VOICE_PARTICIPANT_REFRESH_INTERVAL_MS = 30_000;

export {
  deriveVoiceSidebarParticipants,
  selectVoiceParticipantsState,
  type VoiceParticipantsState,
  type VoiceSidebarLiveMediaKind,
  type VoiceSidebarParticipant,
};

interface UseVoiceParticipantsOptions {
  visibleRooms: RoomSummary[];
  voiceState: VoiceParticipantsState;
  myProfile: UserProfile | null;
}

interface UseVoiceParticipantsResult {
  joinedVoiceRoomId: string | null;
  joiningVoiceRoomId: string | null;
  voiceParticipantsByRoomId: Record<string, VoiceSidebarParticipant[]>;
}

interface VoiceMembershipPreviewState {
  participantIdsByRoom: Record<string, string[]>;
  membersByRoom: Record<string, MemberInfo[]>;
}

function useVoiceMembershipPreviews(
  visibleVoiceRooms: readonly RoomSummary[],
): VoiceMembershipPreviewState {
  const [state, setState] = useState<VoiceMembershipPreviewState>({
    participantIdsByRoom: {},
    membersByRoom: {},
  });

  // Key effects by stable (client_id, room_id) identity so non-membership
  // RoomSummary changes (such as push_rule or unread updates) do not re-fetch.
  const voiceRoomKey = visibleVoiceRooms
    .map((room) => `${room.client_id}\u0001${room.room_id}`)
    .sort()
    .join("\u0000");
  const voiceRoomsSnapshot = useMemo(
    () => (voiceRoomKey === ""
      ? []
      : voiceRoomKey.split("\u0000").map((entry) => {
          const [client_id, room_id] = entry.split("\u0001");
          return { client_id: client_id!, room_id: room_id! };
        })),
    [voiceRoomKey],
  );

  useEffect(() => {
    const visibleRoomIds = new Set(voiceRoomsSnapshot.map((room) => room.room_id));
    setState((current) => ({
      participantIdsByRoom: Object.fromEntries(
        Object.entries(current.participantIdsByRoom).filter(([roomId]) => visibleRoomIds.has(roomId)),
      ),
      membersByRoom: Object.fromEntries(
        Object.entries(current.membersByRoom).filter(([roomId]) => visibleRoomIds.has(roomId)),
      ),
    }));
  }, [voiceRoomsSnapshot]);

  useEffect(() => {
    let cancelled = false;
    const roomsById = new Map(voiceRoomsSnapshot.map((room) => [room.room_id, room] as const));
    const inFlightByRoom = new Set<string>();
    const dirtyByRoom = new Set<string>();

    const refreshRoomOnce = async (roomId: string) => {
      const room = roomsById.get(roomId);
      if (!room) return;
      const participants = await getRoomVoiceParticipants(room.client_id, room.room_id).catch(() => null);
      if (cancelled || participants === null) return;
      const participantIds = Array.from(new Set(participants.map((participant) => participant.user_id)));
      setState((current) => {
        const retained = retainEqualValue(
          current.participantIdsByRoom[roomId] ?? [],
          participantIds,
        );
        if (retained === current.participantIdsByRoom[roomId]) return current;
        return {
          ...current,
          participantIdsByRoom: {
            ...current.participantIdsByRoom,
            [roomId]: retained,
          },
        };
      });
      if (participantIds.length === 0) return;

      const members = await getRoomMembers(room.client_id, room.room_id).catch(() => null);
      if (cancelled || members === null) return;
      setState((current) => {
        const retained = retainEqualValue(
          current.membersByRoom[roomId] ?? [],
          members,
        );
        if (retained === current.membersByRoom[roomId]) return current;
        return {
          ...current,
          membersByRoom: {
            ...current.membersByRoom,
            [roomId]: retained,
          },
        };
      });
    };

    const refreshRoom = async (roomId: string) => {
      if (!roomsById.has(roomId)) return;
      if (inFlightByRoom.has(roomId)) {
        dirtyByRoom.add(roomId);
        return;
      }
      inFlightByRoom.add(roomId);
      try {
        while (!cancelled) {
          dirtyByRoom.delete(roomId);
          await refreshRoomOnce(roomId);
          if (!dirtyByRoom.has(roomId)) break;
        }
      } finally {
        inFlightByRoom.delete(roomId);
        dirtyByRoom.delete(roomId);
      }
    };

    const refreshAllRooms = () => {
      for (const room of roomsById.values()) void refreshRoom(room.room_id);
    };

    refreshAllRooms();
    const refreshInterval = window.setInterval(
      refreshAllRooms,
      VOICE_PARTICIPANT_REFRESH_INTERVAL_MS,
    );
    const unlisten = onCoreEvent((event) => {
      switch (event.domain) {
        case "SyncCompleted":
        case "VoipSessionEnded":
          refreshAllRooms();
          break;
        case "RoomAdded":
        case "RoomUpdated":
        case "RoomVoiceParticipantsChanged":
          if (roomsById.has(event.payload.room_id)) void refreshRoom(event.payload.room_id);
          break;
        case "RoomRemoved":
          if (!roomsById.has(event.payload.room_id)) break;
          setState((current) => {
            const participantIdsByRoom = { ...current.participantIdsByRoom };
            const membersByRoom = { ...current.membersByRoom };
            delete participantIdsByRoom[event.payload.room_id];
            delete membersByRoom[event.payload.room_id];
            return { participantIdsByRoom, membersByRoom };
          });
          break;
        default:
          break;
      }
    });

    return () => {
      cancelled = true;
      window.clearInterval(refreshInterval);
      unlisten();
    };
  }, [voiceRoomsSnapshot]);

  return state;
}

export function useVoiceParticipants({
  visibleRooms,
  voiceState,
  myProfile,
}: UseVoiceParticipantsOptions): UseVoiceParticipantsResult {
  const joinedVoiceRoomId = voiceState.joinedRoomId;
  const joiningVoiceRoomId = voiceState.joiningRoomId;
  const joinedSession = useMemo<VoiceParticipantSession | null>(
    () => joinedVoiceRoomId
      ? {
          localParticipantIdentity: voiceState.localParticipantIdentity,
          participantUserIds: voiceState.participantUserIds,
          activeSpeakers: voiceState.activeSpeakers,
          participantMuteStates: voiceState.participantMuteStates,
          videoPublications: voiceState.videoPublications,
          audioPublications: voiceState.audioPublications,
          isMuted: voiceState.isMuted,
          isDeafened: voiceState.isDeafened,
          isCameraSharing: voiceState.isCameraSharing,
          isScreenSharing: voiceState.isScreenSharing,
        }
      : null,
    [
      joinedVoiceRoomId,
      voiceState.activeSpeakers,
      voiceState.isCameraSharing,
      voiceState.isDeafened,
      voiceState.isMuted,
      voiceState.isScreenSharing,
      voiceState.localParticipantIdentity,
      voiceState.participantMuteStates,
      voiceState.participantUserIds,
      voiceState.audioPublications,
      voiceState.videoPublications,
    ],
  );
  const visibleVoiceRooms = useMemo(
    () => visibleRooms.filter((room) => room.room_type === RoomType.VoipRoom),
    [visibleRooms],
  );
  const previews = useVoiceMembershipPreviews(visibleVoiceRooms);

  const voiceParticipantsByRoomId = useMemo(() => {
    const participantsByRoom: Record<string, VoiceSidebarParticipant[]> = {};
    for (const room of visibleVoiceRooms) {
      const isJoinedRoom = room.room_id === joinedVoiceRoomId && joinedSession !== null;
      const isJoiningRoom = room.room_id === joiningVoiceRoomId;
      let participantIds = isJoinedRoom
        ? selectResolvedParticipantIdentities(
            voiceState.participants,
            joinedSession.participantUserIds,
          )
        : (previews.participantIdsByRoom[room.room_id] ?? []);

      if (isJoiningRoom && myProfile?.user_id) {
        participantIds = [
          ...participantIds.filter(
            (participantId) => !matchesMatrixUserIdentity(participantId, myProfile.user_id),
          ),
          myProfile.user_id,
        ];
      }

      participantsByRoom[room.room_id] = deriveVoiceSidebarParticipants({
        participantIds,
        members: previews.membersByRoom[room.room_id] ?? [],
        session: isJoinedRoom ? joinedSession : null,
        myProfile,
        hasLiveAudioContext: isJoinedRoom,
        isJoiningRoom,
        pendingLocalAudio: isJoiningRoom
          ? {
              manualMuted: voiceState.pendingManualMuted,
              isDeafened: voiceState.pendingDeafened,
            }
          : undefined,
      });
    }
    return participantsByRoom;
  }, [
    joinedSession,
    joinedVoiceRoomId,
    joiningVoiceRoomId,
    myProfile,
    previews.membersByRoom,
    previews.participantIdsByRoom,
    voiceState.participants,
    voiceState.pendingDeafened,
    voiceState.pendingManualMuted,
    visibleVoiceRooms,
  ]);

  return { joinedVoiceRoomId, joiningVoiceRoomId, voiceParticipantsByRoomId };
}
