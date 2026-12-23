import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { TimelineEventData } from "@/core/types";
import { isErrorStatus } from "./event-tile-model";
import { SimpleTooltip } from "@/components/ui/tooltip";

export const StatusIcon = memo(function StatusIcon({ status }: { status: TimelineEventData["status"] }) {
    const { t } = useTranslation();

    if (status === "Synced" || status === "Sent") return null;
    if (status === "Sending") {
        return (
            <SimpleTooltip content={t("timeline.message.status.sending", { defaultValue: "Sending" })}>
                <span
                    role="img"
                    className="text-xs text-muted-foreground"
                    aria-label={t("timeline.message.status.sending", { defaultValue: "Sending" })}
                >
                    ●
                </span>
            </SimpleTooltip>
        );
    }
    if (isErrorStatus(status)) {
        return <span className="text-xs text-destructive" title={status.Error.message}>⚠</span>;
    }
    return null;
});
