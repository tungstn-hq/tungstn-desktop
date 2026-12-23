import { MonitorX, VideoOff } from "lucide-react";
import type { VoiceVideoPublication } from "../state/voice-store";

interface StopWatchingIconProps {
    stream: Pick<VoiceVideoPublication, "source">;
    className?: string;
}

export function StopWatchingIcon({ stream, className }: StopWatchingIconProps) {
    return stream.source === "screen_share" ? (
        <MonitorX className={className} aria-hidden="true" />
    ) : (
        <VideoOff className={className} aria-hidden="true" />
    );
}
