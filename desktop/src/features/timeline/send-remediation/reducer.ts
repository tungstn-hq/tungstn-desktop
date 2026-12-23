import type {
    LocalSendAffectedDevices,
    LocalSendFailureAction,
    LocalSendFailureDescriptor,
    LocalSendFailureScope,
    VerificationFlowRef,
} from "@/core/types";
import { isPersistentSecurityAction, isVerificationAction } from "./model";

export interface RemediationContext {
    clientId: string;
    descriptor: LocalSendFailureDescriptor | null;
    incidentCount: number;
    key: string;
    roomId: string;
    transactionId: string;
    returnFocus?: HTMLElement | null;
}

interface ActiveState {
    context: RemediationContext;
}

export type SendFailureRemediationState =
    | { status: "closed" }
    | (ActiveState & { status: "reviewing" })
    | (ActiveState & { status: "setting_up_device" })
    | (ActiveState & {
        action: LocalSendFailureAction;
        scope: LocalSendFailureScope;
        status: "confirming_persistent_trust_change";
    })
    | (ActiveState & {
        action: LocalSendFailureAction;
        status: "starting_verification";
    })
    | (ActiveState & {
        confirmed: boolean;
        flow: VerificationFlowRef;
        status: "verifying";
    })
    | (ActiveState & {
        action: LocalSendFailureAction;
        scope: LocalSendFailureScope;
        status: "executing_resolution";
    })
    | (ActiveState & {
        action: LocalSendFailureAction;
        ignoredDevices: LocalSendAffectedDevices[];
        resolvedCount: number;
        status: "waiting_for_timeline_update";
    })
    | (ActiveState & {
        currentFailure: LocalSendFailureDescriptor | null;
        status: "stale";
    })
    | (ActiveState & {
        message: string;
        status: "failed";
    });

export type SendFailureRemediationEvent =
    | { context: RemediationContext; type: "review" }
    | {
        action: LocalSendFailureAction;
        context: RemediationContext;
        scope: LocalSendFailureScope;
        type: "request_action";
    }
    | { scope: LocalSendFailureScope; type: "set_scope" }
    | { type: "confirm_persistent_change" }
    | { flow: VerificationFlowRef; type: "verification_started" }
    | { type: "device_setup_required" }
    | { type: "verification_confirmed" }
    | { type: "verification_completed" }
    | { type: "verification_cancelled" }
    | {
        action: LocalSendFailureAction;
        ignoredDevices: LocalSendAffectedDevices[];
        resolvedCount: number;
        type: "resolution_completed";
    }
    | { currentFailure: LocalSendFailureDescriptor | null; type: "timeline_replaced" }
    | { type: "timeline_removed" }
    | { type: "overrides_reset" }
    | { message: string; type: "failed" }
    | { type: "retry_ui" }
    | { type: "close" };

export const CLOSED_REMEDIATION_STATE: SendFailureRemediationState = { status: "closed" };

export function sendFailureRemediationReducer(
    state: SendFailureRemediationState,
    event: SendFailureRemediationEvent,
): SendFailureRemediationState {
    switch (event.type) {
        case "review":
            return { context: event.context, status: "reviewing" };
        case "request_action":
            if (isPersistentSecurityAction(event.action)) {
                return {
                    action: event.action,
                    context: event.context,
                    scope: event.scope,
                    status: "confirming_persistent_trust_change",
                };
            }
            if (isVerificationAction(event.action)) {
                return {
                    action: event.action,
                    context: event.context,
                    status: "starting_verification",
                };
            }
            return {
                action: event.action,
                context: event.context,
                scope: event.scope,
                status: "executing_resolution",
            };
        case "set_scope":
            return state.status === "confirming_persistent_trust_change"
                ? { ...state, scope: event.scope }
                : state;
        case "confirm_persistent_change":
            return state.status === "confirming_persistent_trust_change"
                ? {
                    action: state.action,
                    context: state.context,
                    scope: state.scope,
                    status: "executing_resolution",
                }
                : state;
        case "verification_started":
            return state.status === "starting_verification"
                ? {
                    context: state.context,
                    confirmed: false,
                    flow: event.flow,
                    status: "verifying",
                }
                : state;
        case "device_setup_required":
            return state.status === "starting_verification"
                ? { context: state.context, status: "setting_up_device" }
                : state;
        case "verification_confirmed":
            return state.status === "verifying"
                ? { ...state, confirmed: true }
                : state;
        case "verification_completed":
            return state.status === "verifying" || state.status === "setting_up_device"
                ? {
                    action: "retry",
                    context: state.context,
                    scope: "this_entry",
                    status: "executing_resolution",
                }
                : state;
        case "verification_cancelled":
            return state.status === "verifying" || state.status === "starting_verification"
                || state.status === "setting_up_device"
                ? { context: state.context, status: "reviewing" }
                : state;
        case "resolution_completed":
            return "context" in state
                ? {
                    action: event.action,
                    context: state.context,
                    ignoredDevices: event.ignoredDevices,
                    resolvedCount: event.resolvedCount,
                    status: "waiting_for_timeline_update",
                }
                : state;
        case "timeline_replaced":
            return "context" in state
                ? {
                    context: state.context,
                    currentFailure: event.currentFailure,
                    status: "stale",
                }
                : state;
        case "timeline_removed":
        case "close":
            return CLOSED_REMEDIATION_STATE;
        case "overrides_reset":
            return state.status === "waiting_for_timeline_update"
                ? { ...state, ignoredDevices: [] }
                : state;
        case "failed":
            return "context" in state
                ? { context: state.context, message: event.message, status: "failed" }
                : state;
        case "retry_ui":
            return "context" in state
                ? { context: state.context, status: "reviewing" }
                : state;
    }
}

export type RemediationStateMap = Record<string, SendFailureRemediationState>;

export type RemediationStateMapEvent =
    | { event: SendFailureRemediationEvent; key: string; type: "entry" }
    | {
        currentByTransaction: ReadonlyMap<string, {
            descriptor: LocalSendFailureDescriptor | null;
            key: string;
        }>;
        type: "synchronize_timeline";
    }
    | { type: "reset" };

export function remediationStateMapReducer(
    state: RemediationStateMap,
    event: RemediationStateMapEvent,
): RemediationStateMap {
    if (event.type === "reset") return {};
    if (event.type === "synchronize_timeline") {
        let changed = false;
        const next = { ...state };
        for (const [key, entry] of Object.entries(state)) {
            if (!("context" in entry)) continue;
            const current = event.currentByTransaction.get(entry.context.transactionId);
            if (!current) {
                delete next[key];
                changed = true;
            } else if (current.key !== key && entry.status !== "stale") {
                next[key] = sendFailureRemediationReducer(entry, {
                    currentFailure: current.descriptor,
                    type: "timeline_replaced",
                });
                changed = true;
            }
        }
        return changed ? next : state;
    }

    const previous = state[event.key] ?? CLOSED_REMEDIATION_STATE;
    const nextEntry = sendFailureRemediationReducer(previous, event.event);
    if (nextEntry.status === "closed") {
        if (!(event.key in state)) return state;
        const next = { ...state };
        delete next[event.key];
        return next;
    }
    return { ...state, [event.key]: nextEntry };
}
