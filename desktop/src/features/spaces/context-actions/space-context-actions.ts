import { toast } from "sonner";
import { Copy, LogOut, Plus, Settings, UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ContextAction } from "@/components/context-actions/context-action-types";
import type { SpaceSummary } from "@/core/types";
import { useContextActionHost } from "@/features/context-actions";
import { useRoomPermissions } from "@/features/permissions";
import { writeClipboardText } from "@/lib/clipboard";
import { spaceAddress } from "@/lib/matrix-address";

export function useSpaceContextActions(space: SpaceSummary): ContextAction[] {
    const { t } = useTranslation();
    const host = useContextActionHost();
    const permissions = useRoomPermissions(
        space.client_id,
        space.space_id,
        { enabled: space.membership === "Joined", refreshKey: space.membership },
    );
    const address = spaceAddress(space);
    const canInvite = permissions.status === "ready" && permissions.value.can_invite;
    const hasPrimaryActions = Boolean(host.canAddToSpace || canInvite || host.canOpenSpaceSettings);
    const actions: ContextAction[] = [];

    if (address) {
        actions.push({
            kind: "item",
            id: "space.copy-address",
            label: t("spaceSettings.actions.copyAddress", { defaultValue: "Copy Space Address" }),
            icon: Copy,
            onSelect: () => {
                void writeClipboardText(address).catch(() => {
                    toast.error(t("common.errors.copyFailed", { defaultValue: "Could not copy to clipboard. Please try again." }));
                });
            },
        });
    }

    if (address) {
        actions.push({ kind: "separator", id: "space.after-copy" });
    }

    if (host.canAddToSpace) {
        actions.push({
            kind: "item",
            id: "space.add-to-space",
            label: t("spaces.actions.addToSpace", { defaultValue: "Add to Space" }),
            icon: Plus,
            onSelect: () => host.openAddToSpace(space),
        });
    }

    if (canInvite) {
        actions.push({
            kind: "item",
            id: "space.invite",
            label: t("invite.actions.spaceInviteContext", { defaultValue: "Invite to space" }),
            icon: UserPlus,
            onSelect: () => host.openInviteDialog({ kind: "space", space }),
        });
    }

    if (host.canOpenSpaceSettings) {
        actions.push({
            kind: "item",
            id: "space.open-settings",
            label: t("spaceSettings.actions.openShort", { defaultValue: "Space Settings" }),
            icon: Settings,
            onSelect: () => host.openSpaceSettings(space),
        });
    }

    if (hasPrimaryActions) {
        actions.push({ kind: "separator", id: "space.before-leave" });
    }

    actions.push({
        kind: "item",
        id: "space.leave",
        label: t("spaceSettings.leave.action", { defaultValue: "Leave Space" }),
        icon: LogOut,
        variant: "destructive",
        onSelect: () => host.openLeaveSpaceDialog(space),
    });

    return actions;
}
