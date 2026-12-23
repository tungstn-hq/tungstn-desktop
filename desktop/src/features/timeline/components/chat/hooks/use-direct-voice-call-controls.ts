import type { RoomSummary } from "@/core/types";
import { commandIds } from "@/core/commands/ids";
import { useCommandHandler } from "@/core/commands/use-command";
import { useRoomPermissions } from "@/features/permissions";
import { useVoiceStore } from "@/features/voice";

export function useDirectVoiceCallControls({
    clientId,
    room,
    roomId,
}: {
    clientId: string;
    room: RoomSummary | undefined;
    roomId: string;
}) {
    const joinStatus = useVoiceStore((state) => state.joinState.status);
    const activeVoiceRoomId = useVoiceStore((state) =>
        state.joinState.status === "success" ? state.joinState.data.roomId : null
    );
    const joinRoom = useVoiceStore((s) => s.joinRoom);
    const leaveVoiceCall = useCommandHandler(commandIds.voiceLeaveCall);
    const canStartDirectVoiceCall = Boolean(room?.is_direct && room.member_count === 2);
    const isActiveVoiceRoom = activeVoiceRoomId === roomId;
    const roomPermissions = useRoomPermissions(clientId, roomId, {
        enabled: canStartDirectVoiceCall && Boolean(clientId),
    });
    const canJoinVoice = roomPermissions.status === "ready"
        ? Boolean(roomPermissions.value.can_join_voice)
        : true;
    const permissionDenied = !isActiveVoiceRoom && !canJoinVoice;

    if (!canStartDirectVoiceCall) return undefined;

    return {
        active: isActiveVoiceRoom,
        disabled: joinStatus === "loading" || permissionDenied,
        permissionDenied,
        onClick: () => {
            if (isActiveVoiceRoom) {
                leaveVoiceCall();
                return;
            }
            if (!canJoinVoice) return;
            void joinRoom(clientId, roomId);
        },
    };
}
