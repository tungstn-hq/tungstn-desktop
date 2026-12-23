import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useVoiceStore } from "../state/voice-store";
import type { VoicePreJoinParticipant } from "../state/use-room-voice-preview-participants";
import { VoiceParticipantAvatar } from "./voice-participant-avatar";

const MAX_VISIBLE_PREVIEW_PARTICIPANTS = 6;

interface PreJoinViewProps {
    roomName: string;
    clientId: string;
    roomId: string;
    isLoading: boolean;
    error?: string | null;
    canJoinVoice?: boolean;
    participants?: readonly VoicePreJoinParticipant[];
}

export function PreJoinView({
    roomName,
    clientId,
    roomId,
    isLoading,
    error = null,
    canJoinVoice = true,
    participants = [],
}: PreJoinViewProps) {
    const { t } = useTranslation();
    const joinRoom = useVoiceStore((state) => state.joinRoom);
    const cancelJoin = useVoiceStore((state) => state.cancelJoin);

    const visibleParticipants = participants.slice(0, MAX_VISIBLE_PREVIEW_PARTICIPANTS);
    const overflowCount = Math.max(0, participants.length - visibleParticipants.length);
    const hasParticipants = participants.length > 0;

    const statusText = (() => {
        if (isLoading) {
            return t("voice.status.connecting", { defaultValue: "Voice connecting" });
        }
        if (participants.length === 1 && participants[0]) {
            return t("voice.preJoin.oneParticipant", {
                name: participants[0].displayName,
                defaultValue: "{{name}} is in voice",
            });
        }
        if (participants.length === 2 && participants[0] && participants[1]) {
            return t("voice.preJoin.twoParticipants", {
                first: participants[0].displayName,
                second: participants[1].displayName,
                defaultValue: "{{first}} and {{second}} are in voice",
            });
        }
        if (participants.length > 2) {
            return t("voice.preJoin.manyParticipants", {
                count: participants.length,
                defaultValue: "{{count}} people in voice",
            });
        }
        return t("voice.empty.noOneInVoice", { defaultValue: "No one is in voice" });
    })();

    const joinBlocked = !isLoading && !canJoinVoice;

    let actionLabel: string = t("voice.actions.joinVoice", { defaultValue: "Join Voice" });
    if (isLoading) {
        actionLabel = t("common.actions.cancel", { defaultValue: "Cancel" });
    } else if (error && canJoinVoice) {
        actionLabel = t("common.actions.retry", { defaultValue: "Retry" });
    }

    return (
        <div className="relative flex flex-1 flex-col items-center justify-center overflow-hidden px-4">
            <div
                aria-hidden="true"
                data-slot="prejoin-backdrop"
                className="voice-prejoin-backdrop pointer-events-none absolute inset-0"
            />
            <div className="relative z-10 flex flex-col items-center gap-6 text-center">
                <div className="flex flex-col items-center gap-2">
                    {hasParticipants && !isLoading && (
                        <div
                            data-testid="prejoin-participants"
                            className="mb-2 flex flex-wrap items-center justify-center gap-3"
                        >
                            {visibleParticipants.map((participant) => (
                                <div
                                    key={participant.userId}
                                    className="flex flex-col items-center gap-1.5"
                                >
                                    <VoiceParticipantAvatar
                                        clientId={clientId}
                                        userId={participant.userId}
                                        displayName={participant.displayName}
                                        avatarUrl={participant.avatarUrl}
                                        isSpeaking={false}
                                        avatarSize="lg"
                                        ringStrength="subtle"
                                    />
                                    <span className="max-w-20 truncate text-xs text-muted-foreground">
                                        {participant.displayName}
                                    </span>
                                </div>
                            ))}
                            {overflowCount > 0 && (
                                <div className="flex flex-col items-center gap-1.5">
                                    <span className="flex h-12 w-12 items-center justify-center rounded-full bg-muted text-sm font-medium text-muted-foreground">
                                        +{overflowCount}
                                    </span>
                                    <span className="text-xs text-muted-foreground">
                                        {t("voice.preJoin.moreParticipants", {
                                            count: overflowCount,
                                            defaultValue: "+{{count}} more",
                                        })}
                                    </span>
                                </div>
                            )}
                        </div>
                    )}
                    <h2 className="text-3xl font-semibold tracking-tight text-foreground">
                        {roomName}
                    </h2>
                    <p className="text-sm text-muted-foreground">{statusText}</p>
                    {joinBlocked && (
                        <p role="status" className="max-w-md text-sm text-muted-foreground">
                            {t("voice.preJoin.noPermission", {
                                defaultValue: "Your role does not have permission to join voice in this room.",
                            })}
                        </p>
                    )}
                    {!joinBlocked && error && (
                        <p role="status" className="max-w-md truncate text-sm text-destructive">
                            {t("voice.status.connectionFailed", { defaultValue: "Voice connection failed" })}: {error}
                        </p>
                    )}
                </div>
                <Button
                    type="button"
                    size="lg"
                    variant={isLoading ? "outline" : "default"}
                    disabled={joinBlocked}
                    onClick={() => {
                        if (isLoading) {
                            void cancelJoin();
                        } else if (canJoinVoice) {
                            void joinRoom(clientId, roomId);
                        }
                    }}
                    className="h-11 rounded-xl px-6 text-sm font-semibold"
                >
                    {actionLabel}
                </Button>
            </div>
        </div>
    );
}
