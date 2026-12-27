import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { StatusPanel } from "@/components/ui/status-panel";
import {
    RoomReplacementActionControl,
    type RoomReplacementAction,
    type RoomReplacementPreviewStatus,
} from "@/features/rooms";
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
    isReplaced?: boolean;
    replacementAction?: RoomReplacementAction;
    replacementPreviewStatus?: RoomReplacementPreviewStatus;
    onRetryReplacementPreview?: () => void;
}

export function PreJoinView({
    roomName,
    clientId,
    roomId,
    isLoading,
    error = null,
    canJoinVoice = true,
    participants = [],
    isReplaced = false,
    replacementAction,
    replacementPreviewStatus = "idle",
    onRetryReplacementPreview,
}: PreJoinViewProps) {
    const { t } = useTranslation();
    const joinRoom = useVoiceStore((state) => state.joinRoom);
    const cancelJoin = useVoiceStore((state) => state.cancelJoin);

    if (isReplaced) {
        let replacementCta: React.ReactNode = null;
        if (replacementAction) {
            replacementCta = (
                <RoomReplacementActionControl
                    action={replacementAction}
                    size="lg"
                    emphasis="primary"
                    showIcon
                    className="h-11 rounded-xl px-6 text-sm font-semibold"
                />
            );
        } else if (replacementPreviewStatus === "loading") {
            replacementCta = (
                <p
                    role="status"
                    className="inline-flex items-center gap-2 text-sm text-muted-foreground"
                >
                    <Loader2
                        aria-hidden="true"
                        className="size-4 animate-spin motion-reduce:animate-none"
                    />
                    {t("voice.preJoin.checkingReplacement", {
                        defaultValue: "Checking the replacement room…",
                    })}
                </p>
            );
        } else if (replacementPreviewStatus === "error") {
            replacementCta = (
                <div className="flex flex-col items-center gap-3">
                    <p role="status" className="max-w-md text-sm text-muted-foreground">
                        {t("voice.preJoin.replacementCheckFailed", {
                            defaultValue: "Couldn’t check access to the replacement room.",
                        })}
                    </p>
                    {onRetryReplacementPreview && (
                        <Button
                            type="button"
                            size="lg"
                            variant="outline"
                            onClick={onRetryReplacementPreview}
                            className="h-11 rounded-xl px-6 text-sm font-semibold"
                        >
                            {t("common.actions.retry", { defaultValue: "Retry" })}
                        </Button>
                    )}
                </div>
            );
        } else {
            replacementCta = (
                <p role="status" className="max-w-md text-sm text-muted-foreground">
                    {t("voice.preJoin.replacementUnavailable", {
                        defaultValue: "The replacement room isn’t available to join directly.",
                    })}
                </p>
            );
        }

        return (
            <div className="relative flex flex-1 flex-col items-center justify-center overflow-hidden px-4">
                <div
                    aria-hidden="true"
                    data-slot="prejoin-backdrop"
                    className="voice-prejoin-backdrop pointer-events-none absolute inset-0"
                />
                <div className="relative z-10 flex w-full max-w-md flex-col items-center gap-6 text-center">
                    <h2 className="text-3xl font-semibold tracking-tight text-foreground">
                        {roomName}
                    </h2>
                    <StatusPanel layout="panel" variant="warning" className="w-full text-left">
                        <p className="font-medium text-foreground">
                            {t("timeline.upgrade.oldRoom.title", {
                                defaultValue: "This room has been replaced",
                            })}
                        </p>
                        <p className="mt-0.5 text-muted-foreground">
                            {t("voice.preJoin.replacedDescription", {
                                defaultValue: "Voice calls have moved to the replacement room.",
                            })}
                        </p>
                    </StatusPanel>
                    {replacementCta}
                </div>
            </div>
        );
    }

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
