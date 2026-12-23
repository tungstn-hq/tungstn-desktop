import { useContext, useMemo } from "react";
import type {
    LocalSendFailureAction,
    LocalSendFailureScope,
    TimelineEventData,
} from "@/core/types";
import { SendFailureRemediationContext } from "./coordinator";
import {
    normalizeLocalSendFailure,
    remediationKey,
    type NormalizedLocalSendFailure,
} from "./model";
import {
    CLOSED_REMEDIATION_STATE,
    type RemediationContext,
    type SendFailureRemediationState,
} from "./reducer";

export interface SendFailureRemediationController {
    cancelVerification: () => Promise<void>;
    close: () => void;
    confirmPersistentChange: () => Promise<void>;
    confirmVerification: () => Promise<void>;
    failure: NormalizedLocalSendFailure;
    incidentCount: number;
    key: string;
    requestAction: (
        action: LocalSendFailureAction,
        scope?: LocalSendFailureScope,
    ) => Promise<void>;
    resetIgnoredDevices: () => Promise<void>;
    review: () => void;
    setScope: (scope: LocalSendFailureScope) => void;
    state: SendFailureRemediationState;
}

export function useSendFailureRemediation(
    clientId: string,
    roomId: string,
    event: TimelineEventData,
): SendFailureRemediationController | null {
    const coordinator = useContext(SendFailureRemediationContext);
    const failure = useMemo(
        () => normalizeLocalSendFailure(event.local_send_state),
        [event.local_send_state],
    );
    const transactionId = event.transaction_id;
    const key = useMemo(() => (
        failure && transactionId
            ? remediationKey(clientId, roomId, transactionId, failure)
            : ""
    ), [clientId, failure, roomId, transactionId]);
    const incidentCount = useMemo(() => {
        if (!failure?.descriptor?.incident_key) return 1;
        return coordinator?.incidentCounts.get(failure.descriptor.incident_key) ?? 1;
    }, [coordinator, failure?.descriptor?.incident_key]);

    const context = useMemo<RemediationContext | null>(() => (
        failure && transactionId && key
            ? {
                clientId,
                descriptor: failure.descriptor,
                incidentCount,
                key,
                roomId,
                transactionId,
            }
            : null
    ), [clientId, failure, incidentCount, key, roomId, transactionId]);
    const state = coordinator?.states[key] ?? CLOSED_REMEDIATION_STATE;

    if (!coordinator || !failure || !context) return null;
    return {
        cancelVerification: () => coordinator.cancelVerification(key),
        close: () => coordinator.close(key),
        confirmPersistentChange: () => coordinator.confirmPersistentChange(key),
        confirmVerification: () => coordinator.confirmVerification(key),
        failure,
        incidentCount,
        key,
        requestAction: (action, scope = "this_entry") => (
            coordinator.requestAction(context, failure, action, scope)
        ),
        resetIgnoredDevices: () => coordinator.resetIgnoredDevices(key),
        review: () => coordinator.review(context),
        setScope: (scope) => coordinator.setScope(key, scope),
        state,
    };
}
