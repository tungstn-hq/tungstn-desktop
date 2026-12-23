import { useRef } from "react";
import { Loader2 } from "lucide-react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type {
    LocalSendFailureAction,
    TimelineEventData,
} from "@/core/types";
import {
    SasVerificationView,
    canPerformVerificationAction,
    selectVerificationSession,
    useVerificationStore,
    verificationInteractiveState,
} from "@/features/verification";
import { localizedPresenter, ReasonTargets } from "./failure-presentation";
import { useSendFailureRemediation } from "./use-send-failure-remediation";

interface SendFailureInlineActionsProps {
    canDiscard: boolean;
    canRetry: boolean;
    clientId: string;
    event: TimelineEventData;
    isDiscarding: boolean;
    isRetrying: boolean;
    onDiscard: () => void | Promise<void>;
    onRetry: () => void | Promise<void>;
    roomId: string;
}

function actionButton(
    label: string,
    onClick: () => void,
    disabled: boolean,
) {
    return (
        <>
            {" · "}
            <Button
                type="button"
                variant="link"
                size="sm"
                onClick={onClick}
                disabled={disabled}
                className="h-auto p-0 text-xs"
            >
                {label}
            </Button>
        </>
    );
}

export function SendFailureInlineActions({
    canDiscard,
    canRetry,
    clientId,
    event,
    isDiscarding,
    isRetrying,
    onDiscard,
    onRetry,
    roomId,
}: SendFailureInlineActionsProps) {
    const { t } = useTranslation();
    const overrideOpener = useRef<HTMLElement | null>(null);
    const controller = useSendFailureRemediation(clientId, roomId, event);
    const verificationFlow = controller?.state.status === "verifying"
        ? controller.state.flow
        : null;
    const verificationSession = useVerificationStore((state) => (
        verificationFlow
            ? selectVerificationSession(state, clientId, verificationFlow)
            : null
    ));
    const interactiveVerificationState =
        verificationInteractiveState(verificationSession);

    if (!controller || event.thread_root_event_id) {
        return (
            <div className="pt-1 text-xs text-destructive">
                {t("timeline.message.undelivered", { defaultValue: "Undelivered" })}
                {canRetry && actionButton(
                    isRetrying
                        ? t("timeline.message.status.retrying", { defaultValue: "Retrying…" })
                        : t("timeline.message.actions.retry", { defaultValue: "Retry" }),
                    () => { void onRetry(); },
                    isRetrying,
                )}
                {canDiscard && actionButton(
                    isDiscarding
                        ? t("timeline.message.status.discarding", { defaultValue: "Discarding…" })
                        : t("timeline.message.actions.discard", { defaultValue: "Discard" }),
                    () => { void onDiscard(); },
                    isDiscarding,
                )}
            </div>
        );
    }

    const { failure, state } = controller;
    const presenter = localizedPresenter(t, failure.reason);
    const actions = failure.availableActions;
    const retry = actions.includes("retry") && canRetry;
    const discard = actions.includes("discard") && canDiscard;
    const verifyAction = actions.find((action) => (
        action === "verify_own_session" || action === "verify_users"
    ));
    const overrideAction = actions.find((action) => (
        action === "ignore_device_trust_and_resend"
        || action === "withdraw_verification_and_resend"
    ));
    const busy = [
        "executing_resolution",
        "starting_verification",
        "setting_up_device",
        "waiting_for_timeline_update",
    ].includes(state.status);

    const request = (action: LocalSendFailureAction) => {
        void controller.requestAction(action);
    };

    const renderVerificationContent = () => {
        if (state.status !== "verifying") return null;
        if (state.confirmed) {
            return (
                <div className="flex items-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("timeline.sendFailure.verification.completing", {
                        defaultValue:
                            "Waiting for both sides to finish verification…",
                    })}
                </div>
            );
        }
        if (interactiveVerificationState && verificationSession) {
            return (
                <SasVerificationView
                    compact
                    state={interactiveVerificationState}
                    waitingFor={state.flow.other_user_id}
                    onCancel={canPerformVerificationAction(
                        verificationSession,
                        "cancel",
                    )
                        ? () => { void controller.cancelVerification(); }
                        : null}
                    onMismatch={canPerformVerificationAction(
                        verificationSession,
                        "mismatch",
                    )
                        ? () => { void controller.cancelVerification(); }
                        : null}
                    onConfirm={canPerformVerificationAction(
                        verificationSession,
                        "confirm",
                    )
                        ? () => { void controller.confirmVerification(); }
                        : null}
                />
            );
        }
        return (
            <div className="flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t("timeline.sendFailure.verification.starting", {
                    defaultValue: "Starting verification…",
                })}
            </div>
        );
    };

    return (
        <div className="pt-1 text-xs text-foreground" data-send-failure={failure.reason.code} tabIndex={-1} aria-label={presenter.title}>
            <p className="text-destructive">{t("timeline.message.undelivered", { defaultValue: "Undelivered" })}</p>
            <div className="mt-1 max-w-2xl text-muted-foreground">
                <span className="font-medium text-foreground">
                    {presenter.title}
                </span>
                {": "}
                {presenter.description}
                {failure.reason.code === "invalid_mime_type" && (
                    <> ({failure.reason.mime_type})</>
                )}
            </div>

            <ReasonTargets reason={failure.reason} />
            <div className="mt-2 flex flex-wrap items-center gap-2">
                {verifyAction && <Button type="button" size="sm" className="h-auto min-h-8 whitespace-normal py-1.5"
                    disabled={busy || state.status === "verifying"} onClick={() => request(verifyAction)}>
                    {verifyAction === "verify_own_session"
                        ? t("timeline.sendFailure.actions.confirmDevice", { defaultValue: "Confirm this device" })
                        : t("timeline.sendFailure.actions.verifyContact", { defaultValue: "Verify contact again" })}
                </Button>}
                {retry && <Button type="button" size="sm" variant={verifyAction ? "ghost" : "default"}
                    className="h-auto min-h-8 whitespace-normal py-1.5" disabled={busy || state.status === "verifying"}
                    onClick={() => request("retry")}>
                    {failure.reason.code === "insecure_devices"
                        ? t("timeline.sendFailure.actions.checkAgain", { defaultValue: "Check again" })
                        : t("timeline.message.actions.retry", { defaultValue: "Retry" })}
                </Button>}
                {discard && <Button type="button" size="sm" variant="ghost" disabled={busy}
                    onClick={() => request("discard")}>
                    {t("timeline.message.actions.discard", { defaultValue: "Discard" })}
                </Button>}
            </div>
            {overrideAction && <details className="mt-2 text-muted-foreground">
                <summary className="cursor-pointer">{t("timeline.sendFailure.otherOptions", { defaultValue: "Other options" })}</summary>
                <Button type="button" size="sm" variant="link" className="mt-1 h-auto max-w-full whitespace-normal p-0 text-xs"
                    disabled={busy || state.status === "verifying"}
                    onClick={(event) => { overrideOpener.current = event.currentTarget; request(overrideAction); }}>
                    {overrideAction === "ignore_device_trust_and_resend"
                        ? t("timeline.sendFailure.actions.ignoreWarnings", { defaultValue: "Ignore device warnings…" })
                        : t("timeline.sendFailure.actions.removeVerification", { defaultValue: "Remove prior verification…" })}
                </Button>
            </details>}
            <AlertDialog open={state.status === "confirming_persistent_trust_change"}
                onOpenChange={(open) => { if (!open && state.status === "confirming_persistent_trust_change") controller.close(); }}>
                <AlertDialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto break-words [overflow-wrap:anywhere] motion-reduce:animate-none"
                    onCloseAutoFocus={(event) => { event.preventDefault(); overrideOpener.current?.focus(); }}>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{t("timeline.sendFailure.override.title", { defaultValue: "Change trust for future messages?" })}</AlertDialogTitle>
                        <AlertDialogDescription>
                            {overrideAction === "ignore_device_trust_and_resend"
                                ? t("timeline.sendFailure.override.devices", { defaultValue: "This persistently ignores trust warnings for exactly these devices on this account. Future encrypted messages may be shared with them until you reset the override in device settings." })
                                : t("timeline.sendFailure.override.identities", { defaultValue: "This removes your prior verification of these people and retries the message. Future messages will treat them as unverified until you verify them again." })}
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <div className="text-sm"><ReasonTargets reason={failure.reason} /></div>
                    <p className="text-sm text-muted-foreground">{t("timeline.sendFailure.override.ordering", { defaultValue: "The message may arrive after newer messages; its original order cannot be restored." })}</p>
                    {state.status === "confirming_persistent_trust_change" && controller.incidentCount > 1 && (
                        <label className="flex items-center gap-2 text-sm">
                            <input type="checkbox" checked={state.scope === "matching_room_incident"}
                                onChange={(event) => controller.setScope(event.currentTarget.checked ? "matching_room_incident" : "this_entry")} />
                            {t("timeline.sendFailure.override.matching", { count: controller.incidentCount,
                                defaultValue: "Also retry {{count}} messages affected by this same problem" })}
                        </label>
                    )}
                    <AlertDialogFooter>
                        <AlertDialogCancel>{t("common.actions.cancel", { defaultValue: "Cancel" })}</AlertDialogCancel>
                        <AlertDialogAction variant="destructive" className="h-auto whitespace-normal"
                            onClick={(event) => { event.preventDefault(); void controller.confirmPersistentChange(); }}>
                            {overrideAction === "ignore_device_trust_and_resend"
                                ? t("timeline.sendFailure.actions.confirmIgnore", { defaultValue: "Ignore warnings and retry" })
                                : t("timeline.sendFailure.actions.confirmRemove", { defaultValue: "Remove verification and retry" })}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
            {state.status === "setting_up_device" && <p role="status" className="mt-2 text-muted-foreground">
                {t("timeline.sendFailure.settingUpDevice", { defaultValue: "Confirm this device in the setup window. Your queued message will retry when the device is ready." })}
            </p>}

            {state.status === "starting_verification" && (
                <div className="mt-2 flex items-center gap-2 text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("timeline.sendFailure.verification.starting", {
                        defaultValue: "Starting verification…",
                    })}
                </div>
            )}

            {state.status === "verifying" && (
                <div className="mt-2 max-w-2xl rounded-md border border-border bg-card p-3 text-muted-foreground">
                    {renderVerificationContent()}
                </div>
            )}

            {state.status === "waiting_for_timeline_update" && (
                <div className="mt-2 flex max-w-2xl flex-wrap items-center gap-2 text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    {t("timeline.sendFailure.waitingForSdk", {
                        defaultValue: "Waiting for the message status to update…",
                    })}
                    {state.ignoredDevices.length > 0 && (
                        <Button
                            type="button"
                            variant="link"
                            size="sm"
                            className="h-auto p-0 text-xs"
                            onClick={() => { void controller.resetIgnoredDevices(); }}
                        >
                            {t("timeline.sendFailure.actions.resetOverride", {
                                defaultValue: "Reset override",
                            })}
                        </Button>
                    )}
                </div>
            )}

            {state.status === "stale" && (
                <div className="mt-2 text-muted-foreground">
                    {t("timeline.sendFailure.stale", {
                        defaultValue:
                            "The problem with this message changed. Review its current status before trying again.",
                    })}
                    {actionButton(
                        t("common.actions.dismiss", { defaultValue: "Dismiss" }),
                        controller.close,
                        false,
                    )}
                </div>
            )}

            {state.status === "failed" && (
                <div role="alert" className="mt-2 text-muted-foreground">
                    {state.message}
                    {actionButton(
                        t("common.actions.tryAgain", { defaultValue: "Try again" }),
                        controller.review,
                        false,
                    )}
                </div>
            )}

            {(!failure.supported || failure.reason.code === "generic") && (
                <details className="mt-1 max-w-2xl text-muted-foreground">
                    <summary>
                        {t("timeline.sendFailure.details", { defaultValue: "Technical details" })}
                    </summary>
                    <p className="mt-1 break-words">{failure.diagnostic}</p>
                </details>
            )}

        </div>
    );
}
