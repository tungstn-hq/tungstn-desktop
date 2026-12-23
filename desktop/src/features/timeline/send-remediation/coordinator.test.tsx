// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
    TimelineEventData,
    VerificationSession,
    VerificationSessionState,
} from "@/core/types";
import { useVerificationStore } from "@/features/verification";
import { useClientStore } from "@/stores/client-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { SendFailureRemediationCoordinator } from "./coordinator";
import type { SendFailureRemediationPorts } from "./ports";
import {
    type SendFailureRemediationController,
    useSendFailureRemediation,
} from "./use-send-failure-remediation";

function failedEvent(transactionId = "tx"): TimelineEventData {
    return {
        content: {
            type: "Text",
            body: "hello",
            format: null,
            formatted_body: null,
        },
        event_or_transaction_id: transactionId,
        is_edited: false,
        is_redacted: false,
        is_remote: false,
        local_send_state: {
            Error: {
                failure: {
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
                },
                is_recoverable: false,
                message: "identity changed",
            },
        },
        mentioned_user_ids: [],
        raw_json: null,
        reactions: [],
        remote_event_id: null,
        reply_details: null,
        reply_to_event_id: null,
        room_mention: false,
        sender_avatar_url: null,
        sender_id: "@me:example.org",
        sender_name: "Me",
        status: { Error: { message: "identity changed" } },
        timeline_item_id: transactionId,
        timestamp: 1,
        transaction_id: transactionId,
    };
}

function ports(): SendFailureRemediationPorts {
    return {
        cancelVerification: vi.fn(async () => {}),
        confirmVerification: vi.fn(async () => {}),
        discardLegacy: vi.fn(async () => {}),
        mismatchVerification: vi.fn(async () => {}),
        resetIgnoredDeviceTrust: vi.fn(async () => {}),
        resolveFailure: vi.fn(async () => ({ resolved_count: 1, type: "resolved" as const })),
        retryLegacy: vi.fn(async () => {}),
    };
}

function verificationSession(
    state: VerificationSessionState,
): VerificationSession {
    return {
        client_id: "client",
        flow: {
            flow_id: "flow",
            other_user_id: "@alice:example.org",
        },
        direction: "outgoing",
        other_device_id: "ALICE",
        is_self_verification: false,
        room_id: null,
        event_id: null,
        state,
        sequence: 1,
    };
}

let latest: SendFailureRemediationController | null = null;

function Harness({
    clientId,
    event,
}: {
    clientId: string;
    event: TimelineEventData;
}) {
    latest = useSendFailureRemediation(clientId, "!room:example.org", event);
    return null;
}

describe("SendFailureRemediationCoordinator", () => {
    let container: HTMLDivElement;
    let root: Root;
    let testPorts: SendFailureRemediationPorts;
    const event = failedEvent();

    beforeEach(() => {
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
            .IS_REACT_ACT_ENVIRONMENT = true;
        latest = null;
        useClientStore.setState({ activeClientId: "client" });
        testPorts = ports();
        useVerificationStore.getState().reset();
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => root.unmount());
        useVerificationStore.getState().reset();
        container.remove();
    });

    async function render(clientId = "client", events = [event]) {
        await act(async () => {
            useClientStore.setState({ activeClientId: clientId });
            root.render(
                <SendFailureRemediationCoordinator
                    clientId={clientId}
                    roomId="!room:example.org"
                    events={events}
                    ports={testPorts}
                >
                    <Harness clientId={clientId} event={event} />
                </SendFailureRemediationCoordinator>,
            );
        });
    }

    it("executes a core-authorized action and waits for the SDK timeline update", async () => {
        await render();
        await act(async () => {
            await latest!.requestAction("retry");
        });

        expect(testPorts.resolveFailure).toHaveBeenCalledWith(
            "client",
            "!room:example.org",
            "tx",
            "revision",
            "incident",
            "this_entry",
            "retry",
        );
        expect(latest?.state.status).toBe("waiting_for_timeline_update");

        await render("client", []);
        expect(latest?.state.status).toBe("closed");
    });

    it("surfaces a bridge command failure inline", async () => {
        testPorts.resolveFailure = vi.fn(async () => {
            throw new Error("SDK command failed");
        });
        await render();

        await act(async () => {
            await latest!.requestAction("retry");
        });

        expect(latest?.state).toMatchObject({
            message: "SDK command failed",
            status: "failed",
        });
    });

    it("cancels verification without retrying the wedged message", async () => {
        testPorts.resolveFailure = vi.fn(async () => ({
            flow: {
                flow_id: "flow",
                other_user_id: "@alice:example.org",
            },
            type: "verification_started" as const,
        }));
        await render();

        await act(async () => {
            await latest!.requestAction("verify_users");
            useVerificationStore.getState().applySession(verificationSession({
                phase: "ready",
                supported_methods: ["m.sas.v1"],
                available_actions: ["cancel"],
            }));
        });
        expect(latest?.state.status).toBe("verifying");

        await act(async () => {
            await latest!.cancelVerification();
        });
        expect(testPorts.cancelVerification).toHaveBeenCalledWith("client", {
            flow_id: "flow",
            other_user_id: "@alice:example.org",
        });
        expect(testPorts.resolveFailure).toHaveBeenCalledTimes(1);
        expect(latest?.state.status).toBe("verifying");

        await act(async () => {
            useVerificationStore.getState().applySession(verificationSession({
                phase: "cancelled",
                cancellation: {
                    code: "m.user",
                    reason: "Cancelled",
                    cancelled_by_us: true,
                },
            }));
        });
        expect(latest?.state.status).toBe("reviewing");
    });

    it("reports an emoji mismatch through the distinct SDK action", async () => {
        testPorts.resolveFailure = vi.fn(async () => ({
            flow: {
                flow_id: "flow",
                other_user_id: "@alice:example.org",
            },
            type: "verification_started" as const,
        }));
        await render();
        await act(async () => {
            await latest!.requestAction("verify_users");
            useVerificationStore.getState().applySession(verificationSession({
                phase: "comparing_emojis",
                emojis: [{ symbol: "🐶", description: "Dog" }],
                confirmed_by_us: false,
                available_actions: ["confirm", "mismatch", "cancel"],
            }));
            await Promise.resolve();
        });
        expect(latest?.state).toMatchObject({
            status: "verifying",
        });

        await act(async () => {
            await latest!.cancelVerification();
        });
        expect(testPorts.mismatchVerification).toHaveBeenCalledWith("client", {
            flow_id: "flow",
            other_user_id: "@alice:example.org",
        });
        expect(testPorts.cancelVerification).not.toHaveBeenCalled();
    });

    it("waits for SDK completion after SAS confirmation before retrying", async () => {
        testPorts.resolveFailure = vi.fn(async () => ({
            flow: {
                flow_id: "flow",
                other_user_id: "@alice:example.org",
            },
            type: "verification_started" as const,
        }));
        await render("client", [event, failedEvent("other-tx")]);
        await act(async () => {
            await latest!.requestAction("verify_users");
            useVerificationStore.getState().applySession(verificationSession({
                phase: "comparing_emojis",
                emojis: [{ symbol: "🐶", description: "Dog" }],
                confirmed_by_us: false,
                available_actions: ["confirm", "mismatch", "cancel"],
            }));
        });

        await act(async () => {
            await latest!.confirmVerification();
        });
        expect(latest?.state).toMatchObject({
            confirmed: true,
            status: "verifying",
        });
        expect(testPorts.resolveFailure).toHaveBeenCalledTimes(1);

        await act(async () => {
            useVerificationStore.getState().applySession(
                verificationSession({ phase: "done" }),
            );
            await Promise.resolve();
        });
        expect(testPorts.resolveFailure).toHaveBeenCalledTimes(2);
        expect(testPorts.resolveFailure).toHaveBeenLastCalledWith(
            "client",
            "!room:example.org",
            "tx",
            "revision",
            "incident",
            "this_entry",
            "retry",
        );
    });

    it("applies a confirmed send-anyway action to the exact failed entry", async () => {
        await render("client", [event, failedEvent("other-tx")]);

        await act(async () => {
            await latest!.requestAction("withdraw_verification_and_resend");
        });
        await act(async () => {
            await latest!.confirmPersistentChange();
        });

        expect(testPorts.resolveFailure).toHaveBeenCalledTimes(1);
        expect(testPorts.resolveFailure).toHaveBeenCalledWith(
            "client",
            "!room:example.org",
            "tx",
            "revision",
            "incident",
            "this_entry",
            "withdraw_verification_and_resend",
        );
    });

    it("clears ephemeral state when the active client changes", async () => {
        await render();
        await act(async () => {
            await latest!.requestAction("withdraw_verification_and_resend");
        });
        expect(latest?.state.status).toBe("confirming_persistent_trust_change");

        await render("replacement-client");
        expect(latest?.state.status).toBe("closed");
    });

    it("coalesces repeated confirmation clicks before React renders", async () => {
        let finish!: (value: { type: "resolved"; resolved_count: number }) => void;
        testPorts.resolveFailure = vi.fn<SendFailureRemediationPorts["resolveFailure"]>(() => new Promise((resolve) => { finish = resolve; }));
        await render();
        await act(async () => { await latest!.requestAction("withdraw_verification_and_resend"); });
        await act(async () => {
            void latest!.confirmPersistentChange();
            void latest!.confirmPersistentChange();
        });
        expect(testPorts.resolveFailure).toHaveBeenCalledTimes(1);
        await act(async () => { finish({ type: "resolved", resolved_count: 1 }); });
    });

    it("ignores pending results and retained actions after same-account generation replacement", async () => {
        let finish!: (value: { type: "verification_started"; flow: { flow_id: string; other_user_id: string } }) => void;
        testPorts.resolveFailure = vi.fn<SendFailureRemediationPorts["resolveFailure"]>(() => new Promise((resolve) => { finish = resolve; }));
        await render();
        const retired = latest!;
        await act(async () => { void retired.requestAction("verify_users"); });
        await act(async () => { invalidateWorkspace(); });
        await act(async () => {
            finish({ type: "verification_started", flow: { flow_id: "flow", other_user_id: "@alice:example.org" } });
            await retired.requestAction("discard");
            useVerificationStore.getState().applySession(verificationSession({ phase: "done" }));
        });
        expect(latest?.state.status).toBe("closed");
        expect(testPorts.resolveFailure).toHaveBeenCalledTimes(1);
    });

    it("does not retry when cancellation is pending and the SDK reports done", async () => {
        testPorts.resolveFailure = vi.fn<SendFailureRemediationPorts["resolveFailure"]>(async () => ({ type: "verification_started",
            flow: { flow_id: "flow", other_user_id: "@alice:example.org" } }));
        let finish!: () => void;
        testPorts.cancelVerification = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
        await render();
        await act(async () => {
            await latest!.requestAction("verify_users");
            useVerificationStore.getState().applySession(verificationSession({ phase: "ready", available_actions: ["cancel"], supported_methods: ["m.sas.v1"] }));
        });
        await act(async () => {
            void latest!.cancelVerification();
            useVerificationStore.getState().applySession(verificationSession({ phase: "done" }));
        });
        await act(async () => { finish(); });
        expect(testPorts.resolveFailure).toHaveBeenCalledTimes(1);
    });

    it("does not retry when the same render removes a message and completes verification", async () => {
        testPorts.resolveFailure = vi.fn<SendFailureRemediationPorts["resolveFailure"]>(async () => ({ type: "verification_started",
            flow: { flow_id: "flow", other_user_id: "@alice:example.org" } }));
        await render();
        await act(async () => { await latest!.requestAction("verify_users"); });
        await act(async () => {
            useVerificationStore.getState().applySession(verificationSession({ phase: "done" }));
            root.render(<SendFailureRemediationCoordinator clientId="client" roomId="!room:example.org"
                events={[]} ports={testPorts}><Harness clientId="client" event={event} /></SendFailureRemediationCoordinator>);
        });
        expect(testPorts.resolveFailure).toHaveBeenCalledTimes(1);
        expect(latest?.state.status).toBe("closed");
    });
});
