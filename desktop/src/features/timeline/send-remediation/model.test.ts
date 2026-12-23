import { describe, expect, it } from "vitest";
import {
    normalizeLocalSendFailure,
    normalizedFailureFromDescriptor,
    remediationKey,
} from "./model";

describe("send-failure contract normalization", () => {
    it("accepts a current descriptor and keeps only actions paired with its reason", () => {
        const failure = normalizeLocalSendFailure({
            Error: {
                message: "unsigned device",
                is_recoverable: false,
                failure: {
                    contract_version: 1,
                    reason: {
                        code: "insecure_devices",
                        affected: [{
                            user_id: "@alice:example.org",
                            device_ids: ["A"],
                        }],
                    },
                    available_actions: [
                        "retry",
                        "ignore_device_trust_and_resend",
                        "withdraw_verification_and_resend",
                        "discard",
                    ],
                    failure_revision: "revision",
                    incident_key: "incident",
                },
            },
        });

        expect(failure).toMatchObject({
            supported: true,
            availableActions: [
                "retry",
                "ignore_device_trust_and_resend",
                "discard",
            ],
            reason: {
                code: "insecure_devices",
                affected: [{
                    user_id: "@alice:example.org",
                    device_ids: ["A"],
                }],
            },
        });
    });

    it("handles an older HMR core descriptor without throwing or authorizing trust changes", () => {
        const failure = normalizeLocalSendFailure({
            Error: { message: "legacy send error" },
        });

        expect(failure).toEqual({
            availableActions: ["retry", "discard"],
            descriptor: null,
            diagnostic: "legacy send error",
            isRecoverable: false,
            reason: { code: "unknown" },
            supported: false,
        });
    });

    it("reconstructs current and legacy failures for coordinator retries", () => {
        const current = normalizeLocalSendFailure({
            Error: {
                message: "identity changed",
                failure: {
                    contract_version: 1,
                    reason: {
                        code: "identity_violations",
                        user_ids: ["@alice:example.org"],
                    },
                    available_actions: ["retry", "verify_users", "discard"],
                    failure_revision: "revision",
                    incident_key: "incident",
                },
            },
        })!;

        expect(normalizedFailureFromDescriptor(current.descriptor)).toMatchObject({
            availableActions: ["retry", "verify_users", "discard"],
            descriptor: current.descriptor,
            supported: true,
        });
        expect(normalizedFailureFromDescriptor(null)).toEqual({
            availableActions: ["retry", "discard"],
            descriptor: null,
            diagnostic: "The Matrix send queue reported an unknown error.",
            isRecoverable: false,
            reason: { code: "unknown" },
            supported: false,
        });
    });

    it("handles a future contract and reason with the safe fallback", () => {
        const futureVersion = normalizeLocalSendFailure({
            Error: {
                message: "future",
                failure: {
                    contract_version: 2,
                    reason: { code: "future_crypto_problem" },
                    available_actions: ["ignore_device_trust_and_resend"],
                    failure_revision: "future",
                    incident_key: "future",
                },
            },
        });
        const futureReason = normalizeLocalSendFailure({
            Error: {
                message: "future",
                failure: {
                    contract_version: 1,
                    reason: { code: "future_crypto_problem" },
                    available_actions: [
                        "retry",
                        "ignore_device_trust_and_resend",
                        "discard",
                    ],
                    failure_revision: "future",
                    incident_key: "future",
                },
            },
        });

        expect(futureVersion).toMatchObject({
            supported: false,
            availableActions: ["retry", "discard"],
            descriptor: null,
        });
        expect(futureReason).toMatchObject({
            supported: true,
            availableActions: ["retry", "discard"],
            reason: { code: "unknown" },
        });
    });

    it("creates distinct keys when the SDK failure revision changes", () => {
        const first = normalizeLocalSendFailure({
            Error: {
                message: "failed",
                failure: {
                    contract_version: 1,
                    reason: { code: "generic" },
                    available_actions: ["retry", "discard"],
                    failure_revision: "one",
                    incident_key: null,
                },
            },
        })!;
        const second = {
            ...first,
            descriptor: {
                ...first.descriptor!,
                failure_revision: "two",
            },
        };

        expect(remediationKey("client", "!room", "tx", first))
            .not.toBe(remediationKey("client", "!room", "tx", second));
    });

});
