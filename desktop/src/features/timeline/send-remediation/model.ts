import type {
    LocalSendAffectedDevices,
    LocalSendFailureAction,
    LocalSendFailureDescriptor,
    LocalSendFailureReason,
    TimelineEventData,
} from "@/core/types";

export const SEND_FAILURE_CONTRACT_VERSION = 1;

const KNOWN_ACTIONS = new Set<LocalSendFailureAction>([
    "retry",
    "ignore_device_trust_and_resend",
    "withdraw_verification_and_resend",
    "verify_own_session",
    "verify_users",
    "discard",
]);

const SAFE_FALLBACK_ACTIONS: LocalSendFailureAction[] = ["retry", "discard"];

export interface NormalizedLocalSendFailure {
    availableActions: LocalSendFailureAction[];
    descriptor: LocalSendFailureDescriptor | null;
    diagnostic: string;
    isRecoverable: boolean;
    reason: LocalSendFailureReason;
    supported: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function parseAffectedDevices(value: unknown): LocalSendAffectedDevices[] | null {
    if (!Array.isArray(value)) return null;
    const affected: LocalSendAffectedDevices[] = [];
    for (const entry of value) {
        if (
            !isRecord(entry)
            || typeof entry.user_id !== "string"
            || !isStringArray(entry.device_ids)
        ) {
            return null;
        }
        affected.push({
            user_id: entry.user_id,
            device_ids: [...entry.device_ids],
        });
    }
    return affected;
}

function parseReason(value: unknown): LocalSendFailureReason {
    if (!isRecord(value) || typeof value.code !== "string") return { code: "unknown" };
    switch (value.code) {
        case "transient":
        case "cross_verification_required":
        case "missing_media_content":
        case "generic":
        case "unknown":
            return { code: value.code };
        case "insecure_devices": {
            const affected = parseAffectedDevices(value.affected);
            return affected ? { code: "insecure_devices", affected } : { code: "unknown" };
        }
        case "identity_violations":
            return isStringArray(value.user_ids)
                ? { code: "identity_violations", user_ids: [...value.user_ids] }
                : { code: "unknown" };
        case "invalid_mime_type":
            return typeof value.mime_type === "string"
                ? { code: "invalid_mime_type", mime_type: value.mime_type }
                : { code: "unknown" };
        default:
            return { code: "unknown" };
    }
}

function actionMatchesReason(
    action: LocalSendFailureAction,
    reason: LocalSendFailureReason,
): boolean {
    switch (action) {
        case "retry":
        case "discard":
            return true;
        case "ignore_device_trust_and_resend":
            return reason.code === "insecure_devices";
        case "withdraw_verification_and_resend":
        case "verify_users":
            return reason.code === "identity_violations";
        case "verify_own_session":
            return reason.code === "cross_verification_required";
    }
}

function fallback(
    diagnostic: string,
    isRecoverable: boolean,
): NormalizedLocalSendFailure {
    return {
        availableActions: SAFE_FALLBACK_ACTIONS,
        descriptor: null,
        diagnostic,
        isRecoverable,
        reason: { code: "unknown" },
        supported: false,
    };
}

export function normalizeLocalSendFailure(
    localSendState: TimelineEventData["local_send_state"] | unknown,
): NormalizedLocalSendFailure | null {
    if (!isRecord(localSendState) || !isRecord(localSendState.Error)) return null;

    const error = localSendState.Error;
    const diagnostic = typeof error.message === "string"
        ? error.message
        : "The Matrix send queue reported an unknown error.";
    const isRecoverable = error.is_recoverable === true;
    const rawDescriptor = error.failure;
    if (!isRecord(rawDescriptor)) return fallback(diagnostic, isRecoverable);
    if (rawDescriptor.contract_version !== SEND_FAILURE_CONTRACT_VERSION) {
        return fallback(diagnostic, isRecoverable);
    }
    if (
        typeof rawDescriptor.failure_revision !== "string"
        || rawDescriptor.failure_revision.length === 0
        || !(typeof rawDescriptor.incident_key === "string" || rawDescriptor.incident_key === null)
        || !Array.isArray(rawDescriptor.available_actions)
    ) {
        return fallback(diagnostic, isRecoverable);
    }

    const reason = parseReason(rawDescriptor.reason);
    const availableActions = rawDescriptor.available_actions
        .filter((action): action is LocalSendFailureAction => (
            typeof action === "string"
            && KNOWN_ACTIONS.has(action as LocalSendFailureAction)
        ))
        .filter((action) => actionMatchesReason(action, reason));
    const descriptor: LocalSendFailureDescriptor = {
        available_actions: availableActions,
        contract_version: SEND_FAILURE_CONTRACT_VERSION,
        failure_revision: rawDescriptor.failure_revision,
        incident_key: rawDescriptor.incident_key,
        reason,
    };

    return {
        availableActions,
        descriptor,
        diagnostic,
        isRecoverable,
        reason,
        supported: true,
    };
}

export function normalizedFailureFromDescriptor(
    descriptor: LocalSendFailureDescriptor | null,
): NormalizedLocalSendFailure {
    if (!descriptor) {
        return fallback("The Matrix send queue reported an unknown error.", false);
    }
    return {
        availableActions: descriptor.available_actions,
        descriptor,
        diagnostic: "",
        isRecoverable: false,
        reason: descriptor.reason,
        supported: true,
    };
}

export function remediationKey(
    clientId: string,
    roomId: string,
    transactionId: string,
    failure: NormalizedLocalSendFailure,
): string {
    const descriptor = failure.descriptor;
    return JSON.stringify([
        clientId,
        roomId,
        descriptor?.incident_key ?? null,
        transactionId,
        descriptor?.failure_revision ?? "legacy",
    ]);
}

export function isPersistentSecurityAction(action: LocalSendFailureAction): boolean {
    return action === "ignore_device_trust_and_resend"
        || action === "withdraw_verification_and_resend";
}

export function isVerificationAction(action: LocalSendFailureAction): boolean {
    return action === "verify_own_session" || action === "verify_users";
}
