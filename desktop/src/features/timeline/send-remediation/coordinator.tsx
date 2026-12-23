import {
    createContext,
    type ReactNode,
    useCallback,
    useEffect,
    useMemo,
    useReducer,
    useRef,
    useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useClientStore } from "@/stores/client-store";
import { subscribeWorkspaceGeneration, workspaceGeneration } from "@/stores/workspace-generation";
import type {
    LocalSendAffectedDevices,
    LocalSendFailureAction,
    LocalSendFailureResolutionResult,
    LocalSendFailureScope,
    TimelineEventData,
} from "@/core/types";
import {
    canPerformVerificationAction,
    findVerificationSession,
    openSecuritySetup,
    useVerificationStore,
} from "@/features/verification";
import {
    isPersistentSecurityAction,
    normalizeLocalSendFailure,
    normalizedFailureFromDescriptor,
    remediationKey,
    type NormalizedLocalSendFailure,
} from "./model";
import {
    type RemediationContext,
    type RemediationStateMap,
    remediationStateMapReducer,
    type SendFailureRemediationEvent,
} from "./reducer";
import {
    DEFAULT_SEND_FAILURE_REMEDIATION_PORTS,
    type SendFailureRemediationPorts,
} from "./ports";

export interface CoordinatorValue {
    cancelVerification: (key: string) => Promise<void>;
    close: (key: string) => void;
    confirmPersistentChange: (key: string) => Promise<void>;
    confirmVerification: (key: string) => Promise<void>;
    incidentCounts: ReadonlyMap<string, number>;
    requestAction: (
        context: RemediationContext,
        failure: NormalizedLocalSendFailure,
        action: LocalSendFailureAction,
        scope: LocalSendFailureScope,
    ) => Promise<void>;
    resetIgnoredDevices: (key: string) => Promise<void>;
    review: (context: RemediationContext) => void;
    setScope: (key: string, scope: LocalSendFailureScope) => void;
    states: RemediationStateMap;
}

export const SendFailureRemediationContext = createContext<CoordinatorValue | null>(null);

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function ignoredDevicesFor(
    action: LocalSendFailureAction,
    context: RemediationContext,
): LocalSendAffectedDevices[] {
    if (
        action === "ignore_device_trust_and_resend"
        && context.descriptor?.reason.code === "insecure_devices"
    ) {
        return context.descriptor.reason.affected;
    }
    return [];
}

interface SendFailureRemediationCoordinatorProps {
    children: ReactNode;
    clientId: string;
    events: TimelineEventData[];
    ports?: SendFailureRemediationPorts;
    roomId: string;
}

export function SendFailureRemediationCoordinator({
    ...props
}: SendFailureRemediationCoordinatorProps) {
    const generation = useSyncExternalStore(subscribeWorkspaceGeneration, workspaceGeneration);
    return <SessionCoordinator key={JSON.stringify([props.clientId, props.roomId, generation])}
        {...props} generation={generation} />;
}

function SessionCoordinator({
    children,
    clientId,
    events,
    ports = DEFAULT_SEND_FAILURE_REMEDIATION_PORTS,
    roomId,
    generation,
}: SendFailureRemediationCoordinatorProps & { generation: number }) {
    const { t } = useTranslation();
    const [states, dispatch] = useReducer(remediationStateMapReducer, {});
    const alive = useRef(false);
    const commands = useRef(new Map<string, symbol>());
    const setupOwners = useRef(new Map<string, object>());
    const cancelledVerifications = useRef(new Set<string>());
    const verificationCompletionsInFlight = useRef(new Set<string>());
    const verificationSessions = useVerificationStore(
        (state) => state.sessionsByClient[clientId],
    );
    const hydrateVerification = useVerificationStore((state) => state.hydrate);

    const dispatchEntry = useCallback((key: string, event: SendFailureRemediationEvent) => {
        dispatch({ event, key, type: "entry" });
    }, []);

    useEffect(() => {
        alive.current = true;
        return () => { alive.current = false; };
    }, []);

    useEffect(() => {
        void hydrateVerification(clientId).catch(() => undefined);
    }, [clientId, hydrateVerification]);

    const currentByTransaction = useMemo(() => {
        const current = new Map<string, {
            descriptor: NormalizedLocalSendFailure["descriptor"];
            key: string;
        }>();
        for (const event of events) {
            if (!event.transaction_id) continue;
            const failure = normalizeLocalSendFailure(event.local_send_state);
            if (!failure) continue;
            current.set(event.transaction_id, {
                descriptor: failure.descriptor,
                key: remediationKey(clientId, roomId, event.transaction_id, failure),
            });
        }
        return current;
    }, [clientId, events, roomId]);
    const currentEntries = useRef(currentByTransaction);
    currentEntries.current = currentByTransaction;
    const isCurrent = useCallback((context: RemediationContext) => (
        alive.current && workspaceGeneration() === generation
        && useClientStore.getState().activeClientId === clientId
        && context.clientId === clientId && context.roomId === roomId
        && currentEntries.current.get(context.transactionId)?.key === context.key
    ), [clientId, generation, roomId]);
    const incidentCounts = useMemo(() => {
        const counts = new Map<string, number>();
        for (const event of events) {
            const incidentKey = normalizeLocalSendFailure(event.local_send_state)
                ?.descriptor?.incident_key;
            if (incidentKey) counts.set(incidentKey, (counts.get(incidentKey) ?? 0) + 1);
        }
        return counts;
    }, [events]);

    useEffect(() => {
        dispatch({ currentByTransaction, type: "synchronize_timeline" });
    }, [currentByTransaction]);

    const handleResolutionResult = useCallback((
        context: RemediationContext,
        action: LocalSendFailureAction,
        result: LocalSendFailureResolutionResult,
    ) => {
        switch (result.type) {
            case "device_setup_required":
                dispatchEntry(context.key, { type: "device_setup_required" });
                break;
            case "resolved":
                dispatchEntry(context.key, {
                    action,
                    ignoredDevices: ignoredDevicesFor(action, context),
                    resolvedCount: result.resolved_count,
                    type: "resolution_completed",
                });
                break;
            case "verification_started":
                dispatchEntry(context.key, {
                    flow: result.flow,
                    type: "verification_started",
                });
                break;
            case "already_resolved":
                dispatchEntry(context.key, {
                    action,
                    ignoredDevices: [],
                    resolvedCount: 0,
                    type: "resolution_completed",
                });
                break;
            case "stale":
                dispatchEntry(context.key, {
                    currentFailure: result.current_failure,
                    type: "timeline_replaced",
                });
                break;
            case "partial":
                dispatchEntry(context.key, {
                    message: t("timeline.sendFailure.partial", {
                        defaultValue: "{{resolved}} messages resumed, {{stale}} changed, and {{failed}} could not resume. Review the remaining messages.",
                        resolved: result.resolved_count, stale: result.stale_count, failed: result.failed_count,
                    }),
                    type: "failed",
                });
                break;
        }
    }, [dispatchEntry, t]);

    const executeResolution = useCallback(async (
        context: RemediationContext,
        failure: NormalizedLocalSendFailure,
        action: LocalSendFailureAction,
        scope: LocalSendFailureScope,
    ) => {
        if (!isCurrent(context) || commands.current.has(context.key)) return;
        const command = Symbol();
        commands.current.set(context.key, command);
        const current = () => isCurrent(context) && commands.current.get(context.key) === command;
        try {
            if (!failure.descriptor) {
                if (action === "retry") {
                    await ports.retryLegacy(context.clientId, context.roomId, context.transactionId);
                } else if (action === "discard") {
                    await ports.discardLegacy(
                        context.clientId,
                        context.roomId,
                        context.transactionId,
                    );
                } else {
                    throw new Error("This action requires a current SDK failure descriptor.");
                }
                if (!current()) return;
                dispatchEntry(context.key, {
                    action,
                    ignoredDevices: [],
                    resolvedCount: 1,
                    type: "resolution_completed",
                });
                return;
            }

            const result = await ports.resolveFailure(
                context.clientId,
                context.roomId,
                context.transactionId,
                failure.descriptor.failure_revision,
                failure.descriptor.incident_key,
                scope,
                action,
            );
            if (current()) handleResolutionResult(context, action, result);
        } catch (error) {
            if (current()) dispatchEntry(context.key, { message: errorMessage(error), type: "failed" });
        } finally {
            if (commands.current.get(context.key) === command) commands.current.delete(context.key);
        }
    }, [dispatchEntry, handleResolutionResult, isCurrent, ports]);

    useEffect(() => {
        for (const key of setupOwners.current.keys()) {
            if (states[key]?.status !== "setting_up_device") setupOwners.current.delete(key);
        }
        for (const [key, state] of Object.entries(states)) {
            if (state.status !== "setting_up_device" || !isCurrent(state.context)
                || setupOwners.current.has(key)) continue;
            const owner = {};
            setupOwners.current.set(key, owner);
            const current = () => setupOwners.current.get(key) === owner && isCurrent(state.context);
            const request = openSecuritySetup(state.context.clientId, "overview", false, state.context.returnFocus, {
                onDeviceReady: () => {
                    if (!current()) return;
                    setupOwners.current.delete(key);
                    dispatchEntry(key, { type: "verification_completed" });
                    void executeResolution(state.context,
                        normalizedFailureFromDescriptor(state.context.descriptor), "retry", "this_entry");
                },
                onClose: () => {
                    if (!current()) return;
                    setupOwners.current.delete(key);
                    dispatchEntry(key, { type: "verification_cancelled" });
                },
            });
            if (!request) {
                setupOwners.current.delete(key);
                dispatchEntry(key, { type: "failed", message: t("timeline.sendFailure.setupAlreadyOpen", {
                    defaultValue: "Device setup is already open. Finish or close it, then try this message again.",
                }) });
            }
        }
    }, [dispatchEntry, executeResolution, isCurrent, states, t]);

    const requestAction = useCallback(async (
        context: RemediationContext,
        failure: NormalizedLocalSendFailure,
        action: LocalSendFailureAction,
        scope: LocalSendFailureScope,
    ) => {
        if (!isCurrent(context) || commands.current.has(context.key)
            || !failure.availableActions.includes(action)) return;
        if (setupOwners.current.has(context.key) && action !== "discard") return;
        if (action === "verify_own_session") {
            const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            // The composer survives send reconciliation; the trigger may become
            // disabled or disappear as soon as the original queued message resumes.
            context = { ...context, returnFocus: document.querySelector<HTMLElement>("[data-command-target='composer-input']")
                ?? trigger?.closest<HTMLElement>("[data-timeline-item-id], [data-send-failure]") ?? trigger };
        }
        setupOwners.current.delete(context.key);
        cancelledVerifications.current.delete(context.key);
        dispatchEntry(context.key, { action, context, scope, type: "request_action" });
        if (isPersistentSecurityAction(action)) return;
        await executeResolution(context, failure, action, scope);
    }, [dispatchEntry, executeResolution, isCurrent]);

    const review = useCallback((context: RemediationContext) => {
        dispatchEntry(context.key, { context, type: "review" });
    }, [dispatchEntry]);

    const setScope = useCallback((key: string, scope: LocalSendFailureScope) => {
        dispatchEntry(key, { scope, type: "set_scope" });
    }, [dispatchEntry]);

    const confirmPersistentChange = useCallback(async (key: string) => {
        const state = states[key];
        if (state?.status !== "confirming_persistent_trust_change" || !isCurrent(state.context)) return;
        const failure = normalizedFailureFromDescriptor(state.context.descriptor);
        dispatchEntry(key, { type: "confirm_persistent_change" });
        await executeResolution(state.context, failure, state.action, state.scope);
    }, [dispatchEntry, executeResolution, isCurrent, states]);

    const confirmVerification = useCallback(async (key: string) => {
        const state = states[key];
        if (state?.status !== "verifying" || !isCurrent(state.context)) return;
        const session = findVerificationSession(verificationSessions, state.flow);
        if (!session || !canPerformVerificationAction(session, "confirm")) {
            dispatchEntry(key, {
                message: "The Matrix SDK verification flow is not ready to confirm.",
                type: "failed",
            });
            return;
        }
        try {
            await ports.confirmVerification(state.context.clientId, state.flow);
            if (isCurrent(state.context)) dispatchEntry(key, { type: "verification_confirmed" });
        } catch (error) {
            if (isCurrent(state.context)) dispatchEntry(key, { message: errorMessage(error), type: "failed" });
        }
    }, [dispatchEntry, isCurrent, ports, states, verificationSessions]);

    useEffect(() => {
        for (const [key, state] of Object.entries(states)) {
            if (state.status !== "verifying" || !isCurrent(state.context)) continue;
            const session = findVerificationSession(verificationSessions, state.flow);
            if (!session) continue;

            switch (session.state.phase) {
                case "comparing_emojis":
                case "requested":
                case "ready":
                    break;
                case "done": {
                    if (cancelledVerifications.current.has(key)) break;
                    if (verificationCompletionsInFlight.current.has(key)) break;
                    verificationCompletionsInFlight.current.add(key);
                    dispatchEntry(key, { type: "verification_completed" });
                    const failure = normalizedFailureFromDescriptor(state.context.descriptor);
                    void executeResolution(
                        state.context,
                        failure,
                        "retry",
                        "this_entry",
                    ).finally(() => {
                        verificationCompletionsInFlight.current.delete(key);
                    });
                    break;
                }
                case "cancelled":
                case "expired":
                    dispatchEntry(key, { type: "verification_cancelled" });
                    break;
                case "failed":
                    dispatchEntry(key, {
                        message: session.state.error,
                        type: "failed",
                    });
                    break;
            }
        }
    }, [dispatchEntry, executeResolution, isCurrent, states, verificationSessions]);

    const cancelVerification = useCallback(async (key: string) => {
        const state = states[key];
        if (state?.status !== "verifying" || !isCurrent(state.context)) return;
        cancelledVerifications.current.add(key);
        const session = findVerificationSession(verificationSessions, state.flow);
        if (!session) {
            dispatchEntry(key, {
                message: "The Matrix SDK verification flow is no longer available.",
                type: "failed",
            });
            return;
        }
        try {
            if (canPerformVerificationAction(session, "mismatch")) {
                await ports.mismatchVerification(state.context.clientId, state.flow);
            } else if (canPerformVerificationAction(session, "cancel")) {
                await ports.cancelVerification(state.context.clientId, state.flow);
            } else {
                dispatchEntry(key, {
                    message: "The Matrix SDK verification flow no longer allows cancellation.",
                    type: "failed",
                });
            }
        } catch (error) {
            if (isCurrent(state.context)) dispatchEntry(key, { message: errorMessage(error), type: "failed" });
        }
    }, [dispatchEntry, isCurrent, ports, states, verificationSessions]);

    const resetIgnoredDevices = useCallback(async (key: string) => {
        const state = states[key];
        if (state?.status !== "waiting_for_timeline_update" || !isCurrent(state.context)) return;
        try {
            await Promise.all(state.ignoredDevices.flatMap((affected) => (
                affected.device_ids.map((deviceId) => (
                    ports.resetIgnoredDeviceTrust(
                        state.context.clientId,
                        affected.user_id,
                        deviceId,
                    )
                ))
            )));
            if (isCurrent(state.context)) dispatchEntry(key, { type: "overrides_reset" });
        } catch (error) {
            if (isCurrent(state.context)) dispatchEntry(key, { message: errorMessage(error), type: "failed" });
        }
    }, [dispatchEntry, isCurrent, ports, states]);

    const close = useCallback((key: string) => {
        commands.current.delete(key);
        setupOwners.current.delete(key);
        cancelledVerifications.current.add(key);
        dispatchEntry(key, { type: "close" });
    }, [dispatchEntry]);

    const value = useMemo<CoordinatorValue>(() => ({
        cancelVerification,
        close,
        confirmPersistentChange,
        confirmVerification,
        incidentCounts,
        requestAction,
        resetIgnoredDevices,
        review,
        setScope,
        states,
    }), [
        cancelVerification,
        close,
        confirmPersistentChange,
        confirmVerification,
        incidentCounts,
        requestAction,
        resetIgnoredDevices,
        review,
        setScope,
        states,
    ]);

    return (
        <SendFailureRemediationContext.Provider value={value}>
            {children}
        </SendFailureRemediationContext.Provider>
    );
}
