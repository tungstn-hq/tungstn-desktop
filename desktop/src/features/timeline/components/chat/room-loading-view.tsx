import { useLayoutEffect } from "react";
import { Shield, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { RoomSummary } from "@/core/types";
import { markRoomSwitchPhase } from "@/core/performance/room-switch-performance";

interface RoomLoadingViewProps {
    generation: number;
    onOpenRoomSettings: (roomId: string) => void;
    room: RoomSummary;
}

export function RoomLoadingView({
    generation,
    onOpenRoomSettings,
    room,
}: RoomLoadingViewProps) {
    useLayoutEffect(() => {
        markRoomSwitchPhase("room-chrome-committed", {
            generation,
            roomId: room.room_id,
        });
    }, [generation, room.room_id]);

    return (
        <div className="flex h-full min-w-0 flex-1 flex-col" data-room-loading-view={room.room_id}>
            <header
                className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-1 py-1"
                data-room-header={room.room_id}
            >
                <div className="flex min-w-0 flex-1 items-center gap-2.5 px-2">
                    <span
                        className="inline-flex shrink-0 items-center justify-center"
                        aria-hidden="true"
                    >
                        {room.is_encrypted ? (
                            <ShieldCheck className="h-5 w-5 text-success" strokeWidth={1.75} />
                        ) : (
                            <Shield className="h-5 w-5 text-muted-foreground/50" strokeWidth={1.75} />
                        )}
                    </span>
                    <Button
                        type="button"
                        variant="ghost"
                        size="inline"
                        onClick={() => onOpenRoomSettings(room.room_id)}
                        className="group block min-w-0 max-w-full text-left"
                    >
                        <h2 className="min-w-0 text-base font-semibold text-foreground">
                            <span className="inline-block max-w-full truncate align-bottom">
                                {room.display_name}
                            </span>
                        </h2>
                        {room.topic && (
                            <p className="truncate text-xs text-muted-foreground">
                                {room.topic}
                            </p>
                        )}
                    </Button>
                </div>
            </header>
            <div
                aria-busy="true"
                aria-hidden="true"
                className="relative min-h-0 flex-1 bg-background [contain:layout_paint_style]"
                data-timeline-loading-region
            />
        </div>
    );
}
