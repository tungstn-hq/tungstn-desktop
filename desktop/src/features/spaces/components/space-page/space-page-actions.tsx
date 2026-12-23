import { Plus, Settings, UserPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";

interface SpacePageActionsProps {
    mode: "hero" | "sticky";
    canInvite: boolean;
    onInviteClick: () => void;
    onOpenSettings: (() => void) | undefined;
    onAddToSpaceClick: (() => void) | null;
}

export function SpacePageActions({
    canInvite,
    onInviteClick,
    onOpenSettings,
    onAddToSpaceClick,
}: SpacePageActionsProps) {
    const { t } = useTranslation();
    const inviteLabel = t("invite.actions.spaceInvite", { defaultValue: "Invite people" });
    const addToSpaceLabel = t("spaces.actions.add", { defaultValue: "Add to space" });
    const openSettingsLabel = t("spaceSettings.actions.open", { defaultValue: "Space settings" });

    if (!canInvite && !onAddToSpaceClick && !onOpenSettings) {
        return null;
    }

    return (
        <div className="flex shrink-0 items-center gap-1.5">
            {canInvite && (
                <SimpleTooltip content={inviteLabel}>
                    <Button
                        type="button"
                        variant="outline"
                        size="icon-md"
                        onClick={() => onInviteClick()}
                        aria-label={inviteLabel}
                    >
                        <UserPlus aria-hidden="true" className="h-4 w-4" />
                    </Button>
                </SimpleTooltip>
            )}

            {onAddToSpaceClick && (
                <SimpleTooltip content={addToSpaceLabel}>
                    <Button
                        type="button"
                        variant="default"
                        size="icon-md"
                        onClick={() => onAddToSpaceClick()}
                        aria-label={addToSpaceLabel}
                    >
                        <Plus aria-hidden="true" className="h-4 w-4" />
                    </Button>
                </SimpleTooltip>
            )}

            {onOpenSettings && (
                <SimpleTooltip content={openSettingsLabel}>
                    <Button
                        type="button"
                        variant="outline"
                        size="icon-md"
                        onClick={() => onOpenSettings()}
                        aria-label={openSettingsLabel}
                    >
                        <Settings aria-hidden="true" className="h-4 w-4" />
                    </Button>
                </SimpleTooltip>
            )}
        </div>
    );
}
