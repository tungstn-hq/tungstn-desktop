import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { TimelineEventData } from "@/core/types";
import { SendFailureInlineActions } from "@/features/timeline/send-remediation/inline-actions";

interface EventTileDeliveryNoticeProps {
    recoveryFailed?: boolean;
    canDiscard: boolean;
    canRetry: boolean;
    clientId: string;
    event: TimelineEventData;
    isDiscarding: boolean;
    isEdited: boolean;
    isEditing: boolean;
    isRetrying: boolean;
    onDiscard: () => void;
    onRetry: () => void;
    roomId: string;
    undelivered: boolean;
}

export function EventTileDeliveryNotice({
    recoveryFailed,
    canDiscard,
    canRetry,
    clientId,
    event,
    isDiscarding,
    isEdited,
    isEditing,
    isRetrying,
    onDiscard,
    onRetry,
    roomId,
    undelivered,
}: EventTileDeliveryNoticeProps) {
    const { t } = useTranslation();
    if (isEditing) return null;

    return (
        <>
            {recoveryFailed && <p role="alert" className="text-xs text-destructive">
                {t("timeline.thread.recoveryFailed", { defaultValue: "Couldn’t update this queued thread message." })}
            </p>}
            {isEdited && (
                <span className="text-xs leading-4 text-muted-foreground">
                    {t("timeline.message.edited", { defaultValue: "(edited)" })}
                </span>
            )}

            {undelivered && (
                <SendFailureInlineActions
                    canDiscard={canDiscard}
                    canRetry={canRetry}
                    clientId={clientId}
                    event={event}
                    isDiscarding={isDiscarding}
                    isRetrying={isRetrying}
                    onDiscard={onDiscard}
                    onRetry={onRetry}
                    roomId={roomId}
                />
            )}
            {!undelivered && canDiscard && (
                <div className="pt-1 text-xs text-muted-foreground">
                    {t("timeline.message.status.sending", { defaultValue: "Sending" })}
                    {" · "}
                    <Button
                        type="button"
                        variant="link"
                        size="sm"
                        onClick={() => { void onDiscard(); }}
                        disabled={isDiscarding}
                        className="h-auto p-0 text-xs"
                    >
                        {isDiscarding
                            ? t("timeline.message.status.discarding", { defaultValue: "Discarding…" })
                            : t("timeline.message.actions.discard", { defaultValue: "Discard" })}
                    </Button>
                </div>
            )}
        </>
    );
}
