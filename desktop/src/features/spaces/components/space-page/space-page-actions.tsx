import { Plus, Settings, UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
    SimpleTooltip,
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@/components/ui/tooltip";

interface SpacePageActionsProps {
    mode: "hero" | "sticky";
    canInvite: boolean;
    onInviteClick: () => void;
    onOpenSettings: (() => void) | undefined;
    onAddToSpaceClick: (() => void) | null;
}

export function SpacePageActions({
    mode,
    canInvite,
    onInviteClick,
    onOpenSettings,
    onAddToSpaceClick,
}: SpacePageActionsProps) {
    const { t } = useTranslation();
    const openSettingsLabel = t("spaceSettings.actions.open", { defaultValue: "Open space settings" });
    const inviteLabel = t("invite.actions.spaceInvite", { defaultValue: "Invite people" });
    const addToSpaceLabel = t("spaces.actions.addToSpace", { defaultValue: "Add to Space" });
    const iconMode = mode === "sticky";

    let settingsButton = null;
    if (onOpenSettings) {
        settingsButton = (
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        onClick={() => onOpenSettings()}
                        aria-label={openSettingsLabel}
                        className={iconMode ? "h-8 w-8" : undefined}
                    >
                        <Settings className="h-4 w-4" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>{openSettingsLabel}</TooltipContent>
            </Tooltip>
        );
    }

    let inviteButton = null;
    if (canInvite) {
        inviteButton = (
            <SimpleTooltip content={inviteLabel}>
                <Button
                    type="button"
                    variant={iconMode ? "outline" : "default"}
                    size={iconMode ? "icon" : "default"}
                    onClick={() => onInviteClick()}
                    aria-label={inviteLabel}
                    className={iconMode ? "h-8 w-8" : undefined}
                >
                    <UserPlus className="h-4 w-4" />
                    {!iconMode && inviteLabel}
                </Button>
            </SimpleTooltip>
        );
    }

    let addToSpaceButton = null;
    if (onAddToSpaceClick) {
        addToSpaceButton = (
            <Button
                type="button"
                size={iconMode ? "sm" : "default"}
                aria-label={addToSpaceLabel}
                onClick={() => onAddToSpaceClick()}
            >
                <Plus className="h-4 w-4" />
                {addToSpaceLabel}
            </Button>
        );
    }

    const actions = (
        <>
            {settingsButton}
            {inviteButton}
            {addToSpaceButton}
        </>
    );

    if (mode === "hero") {
        return <div className="flex flex-wrap gap-2 pb-2">{actions}</div>;
    }

    return actions;
}
