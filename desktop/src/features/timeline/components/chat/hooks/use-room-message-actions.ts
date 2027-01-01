import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useRoomPermissions } from "@/features/permissions";
import * as roomBridge from "@/core/bridge/rooms";
import type { ReactionExtraMetadata } from "@/core/types";
import type { TimelineRoomActions } from "@/features/timeline/state/timeline-store-access";
import type { ComposerAccess } from "../../composer/composer-access";

export function useRoomMessageActions({
    clientId,
    redactMessage,
    roomId,
    upgraded,
}: {
    clientId: string;
    redactMessage: TimelineRoomActions["redactMessage"];
    roomId: string;
    upgraded: boolean;
}) {
    const { t } = useTranslation();
    const permissionState = useRoomPermissions(clientId, roomId);
    const powers = permissionState.status === "ready" ? permissionState.value : null;
    const permissions = useMemo(() => upgraded && powers ? { ...powers, can_send_message: false } : powers, [powers, upgraded]);
    let composerAccess: ComposerAccess = "checking";
    if (upgraded) composerAccess = "upgraded";
    else if (powers) composerAccess = powers.can_send_message ? "writable" : "restricted";
    else if (permissionState.status === "error") composerAccess = "error";

    const handleToggleReaction = useCallback(
        (eventId: string, key: string, metadata?: ReactionExtraMetadata) => {
            if (!clientId) return;
            roomBridge.toggleReaction(clientId, roomId, eventId, key, metadata).catch(() => toast.error(t("timeline.reactions.failed", { defaultValue: "Could not update the reaction. Try again." })));
        },
        [clientId, roomId, t],
    );

    const handleRedact = useCallback(
        (eventId: string) => {
            if (!clientId) return;
            redactMessage(clientId, roomId, eventId).catch(() => toast.error(t("timeline.message.deleteFailed", { defaultValue: "Could not delete the message. Try again." })));
        },
        [clientId, roomId, redactMessage, t],
    );

    return {
        permissions,
        composerAccess,
        canRedactOthers: permissions?.can_redact_others ?? false,
        handleRedact,
        handleToggleReaction,
    };
}
