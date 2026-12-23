import { CheckCircle2, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { InteractiveVerificationState } from "../state/verification-store";

interface SasVerificationViewProps {
    compact?: boolean;
    actionsDisabled?: boolean;
    showActions?: boolean;
    state: InteractiveVerificationState;
    onCancel: (() => void) | null;
    onConfirm: (() => void) | null;
    onMismatch: (() => void) | null;
    waitingFor?: string | null;
}

function WaitingVerificationView({
    compact,
    disabled,
    onCancel,
    waitingFor,
}: {
    compact: boolean;
    disabled: boolean;
    onCancel: (() => void) | null;
    waitingFor: string | null;
}) {
    const { t } = useTranslation();

    return (
        <div className={cn(
            "flex items-center text-muted-foreground",
            compact ? "gap-2" : "flex-col justify-center gap-4 py-6",
        )}>
            <Loader2
                className={cn(
                    "shrink-0 animate-verification-spinner text-primary motion-reduce:animate-none",
                    compact ? "h-4 w-4" : "h-10 w-10",
                )}
            />
            <div className={compact ? "min-w-0 flex-1" : "text-center"}>
                {!compact && (
                    <h3 className="text-lg font-semibold text-foreground">
                        {t("settings.security.verification.waiting.title", {
                            defaultValue: "Waiting for Device",
                        })}
                    </h3>
                )}
                <p className={compact ? "" : "mt-1 text-sm"}>
                    {waitingFor
                        ? t("timeline.sendFailure.verification.waiting", {
                            userId: waitingFor,
                            defaultValue:
                                "Waiting for {{userId}} to accept the verification request…",
                        })
                        : t("settings.security.verification.waiting.description", {
                            defaultValue: "Accept the verification request on your other device",
                        })}
                </p>
            </div>
            {onCancel && (
                <Button
                    type="button"
                    variant="ghost"
                    size={compact ? "sm" : "default"}
                    className={compact ? "h-auto p-0 text-xs" : undefined}
                    disabled={disabled}
                    onClick={onCancel}
                >
                    {t("common.actions.cancel", { defaultValue: "Cancel" })}
                </Button>
            )}
        </div>
    );
}

export function SasVerificationActions({
    compact = false,
    disabled = false,
    onCancel,
    onConfirm,
    onMismatch,
}: {
    compact?: boolean;
    disabled?: boolean;
    onCancel: (() => void) | null;
    onConfirm: (() => void) | null;
    onMismatch: (() => void) | null;
}) {
    const { t } = useTranslation();

    return (
        <>
            {onMismatch && (
                <Button
                    type="button"
                    size={compact ? "sm" : "default"}
                    variant="destructive-outline"
                    disabled={disabled}
                    onClick={onMismatch}
                >
                    {t("settings.security.verification.compareEmoji.reject", {
                        defaultValue: "They Don't Match",
                    })}
                </Button>
            )}
            {onConfirm && (
                <Button
                    type="button"
                    size={compact ? "sm" : "default"}
                    disabled={disabled}
                    onClick={onConfirm}
                >
                    {!compact && <CheckCircle2 className="h-4 w-4" />}
                    {t("settings.security.verification.compareEmoji.confirm", {
                        defaultValue: "They Match",
                    })}
                </Button>
            )}
            {!onMismatch && !onConfirm && onCancel && (
                <Button
                    type="button"
                    size={compact ? "sm" : "default"}
                    variant="ghost"
                    className={compact ? "h-auto p-0 text-xs" : undefined}
                    disabled={disabled}
                    onClick={onCancel}
                >
                    {t("common.actions.cancel", { defaultValue: "Cancel" })}
                </Button>
            )}
        </>
    );
}

export function SasVerificationView({
    compact = false,
    actionsDisabled = false,
    showActions = true,
    state,
    onCancel,
    onConfirm,
    onMismatch,
    waitingFor = null,
}: SasVerificationViewProps) {
    const { t } = useTranslation();

    switch (state.phase) {
        case "comparing_emojis":
            if (state.emojis.length > 0) break;
            return (
                <WaitingVerificationView
                    compact={compact}
                    disabled={actionsDisabled}
                    onCancel={showActions ? onCancel : null}
                    waitingFor={waitingFor}
                />
            );
        case "requested":
        case "ready":
            return (
                <WaitingVerificationView
                    compact={compact}
                    disabled={actionsDisabled}
                    onCancel={showActions ? onCancel : null}
                    waitingFor={waitingFor}
                />
            );
    }

    return (
        <div className={compact ? "" : "space-y-6"}>
            <div className={compact ? "" : "text-center"}>
                <h3 className={compact ? "font-medium text-foreground" : "text-lg font-semibold text-foreground"}>
                    {t("settings.security.verification.compareEmoji.title", {
                        defaultValue: "Compare Emoji",
                    })}
                </h3>
                <p className={compact ? "mt-1" : "mt-1 text-sm text-muted-foreground"}>
                    {t("settings.security.verification.compareEmoji.description", {
                        defaultValue:
                            "Confirm the following emoji appear on both devices in the same order",
                    })}
                </p>
            </div>

            <div className={cn(
                "flex flex-wrap items-center",
                compact ? "mt-3 gap-2" : "justify-center gap-4",
            )}>
                {state.emojis.map((emoji, index) => (
                    <div
                        key={`${emoji.symbol}-${index}`}
                        className={cn(
                            "flex flex-col items-center border border-border",
                            compact
                                ? "min-w-16 rounded-md px-2 py-1.5"
                                : "min-w-[72px] gap-1 rounded-xl bg-card px-4 py-3",
                        )}
                    >
                        <span className={compact ? "text-xl" : "text-2xl"}>{emoji.symbol}</span>
                        <span className={compact ? "text-[10px]" : "text-xs text-muted-foreground"}>
                            {emoji.description}
                        </span>
                    </div>
                ))}
            </div>

            {showActions && (onMismatch || onConfirm || onCancel) && (
                <div className={cn("flex gap-2", compact ? "mt-3" : "justify-center gap-3")}>
                    <SasVerificationActions
                        compact={compact}
                        disabled={actionsDisabled}
                        onCancel={onCancel}
                        onConfirm={onConfirm}
                        onMismatch={onMismatch}
                    />
                </div>
            )}
        </div>
    );
}
