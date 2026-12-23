import { describe, expect, it } from "vitest";
import type { LocalSendFailureDescriptor } from "@/core/types";
import {
    CLOSED_REMEDIATION_STATE,
    type RemediationContext,
    remediationStateMapReducer,
    sendFailureRemediationReducer,
} from "./reducer";

const descriptor: LocalSendFailureDescriptor = {
    available_actions: [
        "retry",
        "verify_users",
        "withdraw_verification_and_resend",
        "discard",
    ],
    contract_version: 1,
    failure_revision: "revision",
    incident_key: "incident",
    reason: {
        code: "identity_violations",
        user_ids: ["@alice:example.org"],
    },
};

const context: RemediationContext = {
    clientId: "client",
    descriptor,
    incidentCount: 2,
    key: "key",
    roomId: "!room:example.org",
    transactionId: "tx",
};

describe("send-failure remediation reducer", () => {
    it("moves a retry through execution and SDK timeline confirmation", () => {
        const executing = sendFailureRemediationReducer(CLOSED_REMEDIATION_STATE, {
            action: "retry",
            context,
            scope: "this_entry",
            type: "request_action",
        });
        expect(executing).toMatchObject({
            action: "retry",
            status: "executing_resolution",
        });

        const waiting = sendFailureRemediationReducer(executing, {
            action: "retry",
            ignoredDevices: [],
            resolvedCount: 1,
            type: "resolution_completed",
        });
        expect(waiting).toMatchObject({
            resolvedCount: 1,
            status: "waiting_for_timeline_update",
        });
        expect(sendFailureRemediationReducer(waiting, { type: "timeline_removed" }))
            .toEqual(CLOSED_REMEDIATION_STATE);
    });

    it("requires confirmation before a persistent trust change and supports incident scope", () => {
        let state = sendFailureRemediationReducer(CLOSED_REMEDIATION_STATE, {
            action: "withdraw_verification_and_resend",
            context,
            scope: "this_entry",
            type: "request_action",
        });
        expect(state.status).toBe("confirming_persistent_trust_change");

        state = sendFailureRemediationReducer(state, {
            scope: "matching_room_incident",
            type: "set_scope",
        });
        expect(state).toMatchObject({ scope: "matching_room_incident" });

        state = sendFailureRemediationReducer(state, {
            type: "confirm_persistent_change",
        });
        expect(state).toMatchObject({
            action: "withdraw_verification_and_resend",
            scope: "matching_room_incident",
            status: "executing_resolution",
        });
    });

    it("moves verification through SAS, retry, and cancellation", () => {
        const starting = sendFailureRemediationReducer(CLOSED_REMEDIATION_STATE, {
            action: "verify_users",
            context,
            scope: "this_entry",
            type: "request_action",
        });
        expect(starting.status).toBe("starting_verification");

        const verifying = sendFailureRemediationReducer(starting, {
            flow: {
                other_user_id: "@alice:example.org",
                flow_id: "flow",
            },
            type: "verification_started",
        });
        expect(verifying.status).toBe("verifying");

        const confirmed = sendFailureRemediationReducer(verifying, {
            type: "verification_confirmed",
        });
        expect(confirmed).toMatchObject({
            confirmed: true,
            status: "verifying",
        });
        expect(sendFailureRemediationReducer(confirmed, {
            type: "verification_completed",
        })).toMatchObject({
            action: "retry",
            status: "executing_resolution",
        });
        expect(sendFailureRemediationReducer(verifying, {
            type: "verification_cancelled",
        }).status).toBe("reviewing");
    });

    it("surfaces command failures and allows the inline row to review again", () => {
        const reviewing = sendFailureRemediationReducer(CLOSED_REMEDIATION_STATE, {
            context,
            type: "review",
        });
        const failed = sendFailureRemediationReducer(reviewing, {
            message: "SDK command failed",
            type: "failed",
        });
        expect(failed).toMatchObject({
            message: "SDK command failed",
            status: "failed",
        });
        expect(sendFailureRemediationReducer(failed, { type: "retry_ui" }).status)
            .toBe("reviewing");
    });

    it("marks an in-flight action stale when the timeline replaces its SDK descriptor", () => {
        const active = sendFailureRemediationReducer(CLOSED_REMEDIATION_STATE, {
            action: "retry",
            context,
            scope: "this_entry",
            type: "request_action",
        });
        const map = remediationStateMapReducer({ key: active }, {
            currentByTransaction: new Map([[
                "tx",
                {
                    descriptor: { ...descriptor, failure_revision: "new" },
                    key: "new-key",
                },
            ]]),
            type: "synchronize_timeline",
        });

        expect(map.key).toMatchObject({
            currentFailure: { failure_revision: "new" },
            status: "stale",
        });
    });

    it("clears all ephemeral actions on a client switch", () => {
        const active = sendFailureRemediationReducer(CLOSED_REMEDIATION_STATE, {
            context,
            type: "review",
        });
        expect(remediationStateMapReducer({ key: active }, { type: "reset" })).toEqual({});
    });
});
