import type { RoomSummary } from "@/core/types";
import { InvitePreview } from "./invite-preview";
import { RoomHeader } from "./room-header";

export function InvitedRoomView({
    onDeclined,
    onOpenRoomSettings,
    room,
}: {
    onDeclined: () => void;
    onOpenRoomSettings: (roomId: string) => void;
    room: RoomSummary;
}) {
    return (
        <div className="flex h-full min-w-0 flex-1 flex-col">
            <RoomHeader
                room={room}
                showMembers={false}
                searchActive={false}
                searchQuery=""
                onToggleMembers={() => undefined}
                onOpenSettings={() => onOpenRoomSettings(room.room_id)}
                onSearchQueryChange={() => undefined}
                onSearchSubmit={() => undefined}
                onSearchClose={() => undefined}
            />
            <InvitePreview
                room={room}
                onDeclined={onDeclined}
            />
        </div>
    );
}
