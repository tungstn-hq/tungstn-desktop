import { useLayoutEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { refreshRoomPermissions } from "@/features/permissions";
import {
    RoomReplacementActionControl,
    type RoomReplacementAction,
} from "../chat/room-replacement-action";

export type { RoomReplacementAction };
export type ComposerAccess = "writable" | "restricted" | "checking" | "error" | "upgraded";

export function ComposerAccessNotice({ access, clientId, roomId, replacementAction }: {
    access: ComposerAccess;
    clientId: string;
    roomId: string;
    replacementAction?: RoomReplacementAction;
}) {
    const { t } = useTranslation();
    if (access === "writable") return null;
    const labels = {
        restricted: t("timeline.composer.postingRestricted", { defaultValue: "You don’t have permission to post in this room." }),
        checking: t("timeline.composer.checkingPermissions", { defaultValue: "Checking posting permissions…" }),
        error: t("timeline.composer.permissionsUnavailable", { defaultValue: "Couldn’t check your posting permissions." }),
        upgraded: t("timeline.composer.roomUpgraded", { defaultValue: "This conversation continues in the replacement room." }),
    };
    return <div role="status" className="flex min-h-14 flex-wrap content-center items-center justify-center gap-x-3 gap-y-1 border-t p-3 text-center text-sm text-muted-foreground">
        {labels[access]}
        {access === "error" && <Button size="sm" variant="outline" onClick={() => {
            void refreshRoomPermissions(clientId, roomId);
        }}>{t("common.actions.retry", { defaultValue: "Retry" })}</Button>}
        {access === "upgraded" && replacementAction && (
            <RoomReplacementActionControl action={replacementAction} size="sm" />
        )}
    </div>;
}

/** Pending payload preparation must recheck its original destination before sending. */
export function usePostingGuard(clientId: string, roomId: string, allowed: boolean, threadRootId?: string) {
    const guard = useMemo(() => ({ allowed: false }), [clientId, roomId, threadRootId]);
    useLayoutEffect(() => {
        guard.allowed = allowed;
        return () => { guard.allowed = false; };
    }, [allowed, guard]);
    return guard;
}
