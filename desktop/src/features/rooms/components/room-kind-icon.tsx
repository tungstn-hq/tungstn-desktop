import { Hash, Lock, Volume2 } from "lucide-react";
import { RoomType, type RoomSummary } from "@/core/types";

interface RoomKindIconProps {
  room: Pick<RoomSummary, "room_type" | "is_encrypted">;
  className?: string;
}

export function RoomKindIcon({ room, className = "h-4 w-4 text-muted-foreground" }: RoomKindIconProps) {
  if (room.room_type === RoomType.VoipRoom) {
    return <Volume2 className={className} />;
  }
  if (room.is_encrypted) {
    return <Lock className={className} />;
  }
  return <Hash className={className} />;
}
