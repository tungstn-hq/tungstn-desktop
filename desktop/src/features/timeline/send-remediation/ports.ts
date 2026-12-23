import * as timelineBridge from "@/core/bridge/rooms/timeline";
import { resetIgnoredDeviceTrust } from "@/core/bridge/verification";
import { useVerificationStore } from "@/features/verification";
import type {
    LocalSendFailureAction,
    LocalSendFailureResolutionResult,
    LocalSendFailureScope,
    VerificationFlowRef,
} from "@/core/types";

export interface SendFailureRemediationPorts {
    cancelVerification: (clientId: string, flow: VerificationFlowRef) => Promise<void>;
    confirmVerification: (clientId: string, flow: VerificationFlowRef) => Promise<void>;
    discardLegacy: (clientId: string, roomId: string, transactionId: string) => Promise<void>;
    mismatchVerification: (clientId: string, flow: VerificationFlowRef) => Promise<void>;
    resetIgnoredDeviceTrust: (
        clientId: string,
        userId: string,
        deviceId: string,
    ) => Promise<void>;
    resolveFailure: (
        clientId: string,
        roomId: string,
        transactionId: string,
        expectedFailureRevision: string,
        expectedIncidentKey: string | null,
        scope: LocalSendFailureScope,
        action: LocalSendFailureAction,
    ) => Promise<LocalSendFailureResolutionResult>;
    retryLegacy: (clientId: string, roomId: string, transactionId: string) => Promise<void>;
}

export const DEFAULT_SEND_FAILURE_REMEDIATION_PORTS: SendFailureRemediationPorts = {
    cancelVerification: (clientId, flow) => (
        useVerificationStore.getState().cancel(clientId, flow)
    ),
    confirmVerification: (clientId, flow) => (
        useVerificationStore.getState().confirm(clientId, flow)
    ),
    discardLegacy: (clientId, roomId, transactionId) => (
        timelineBridge.discardLocalMessage(clientId, roomId, transactionId)
    ),
    mismatchVerification: (clientId, flow) => (
        useVerificationStore.getState().mismatch(clientId, flow)
    ),
    resetIgnoredDeviceTrust: (clientId, userId, deviceId) => (
        resetIgnoredDeviceTrust(clientId, userId, deviceId)
    ),
    resolveFailure: (
        clientId,
        roomId,
        transactionId,
        expectedFailureRevision,
        expectedIncidentKey,
        scope,
        action,
    ) => timelineBridge.resolveLocalSendFailure(
        clientId,
        roomId,
        transactionId,
        expectedFailureRevision,
        expectedIncidentKey,
        scope,
        action,
    ),
    retryLegacy: (clientId, roomId, transactionId) => (
        timelineBridge.retryLocalMessage(clientId, roomId, transactionId)
    ),
};
