// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityState, TimelineEventData } from "@/core/types";
import { SecuritySetupHost, useVerificationStore } from "@/features/verification";
import { useClientStore } from "@/stores/client-store";
import { invalidateWorkspace } from "@/stores/workspace-generation";
import { resetRegisteredActiveWorkspaceState } from "@/stores/active-workspace-reset-registry";
import { SendFailureRemediationCoordinator } from "./coordinator";
import { SendFailureInlineActions } from "./inline-actions";
import type { SendFailureRemediationPorts } from "./ports";
import { useSendFailureRemediation, type SendFailureRemediationController } from "./use-send-failure-remediation";

const bridge = vi.hoisted(() => ({
    getSecurityState: vi.fn(), recoverWithRecoveryKey: vi.fn(), confirmSasVerification: vi.fn(), mismatchSasVerification: vi.fn(),
    getVerificationSessions: vi.fn(), requestSelfVerification: vi.fn(), cancelVerification: vi.fn(),
}));
vi.mock("@/core/bridge/verification", () => bridge);

const newDevice: SecurityState = {
    device_verification: "unverified", cross_signing_identity_exists: true,
    can_verify_with_another_device: true, cross_signing_private_keys: "missing",
    recovery: "incomplete", backup: "enabled", remote_backup: "present",
    recovery_setup: "recover", recovery_key_id: "synthetic-public-id",
};
const ready: SecurityState = { ...newDevice, device_verification: "verified",
    cross_signing_private_keys: "complete", recovery: "disabled", recovery_setup: "create_key" };
function failedEvent(): TimelineEventData {
    return {
        transaction_id: "original-transaction", local_send_state: { Error: {
            message: "synthetic device failure", is_recoverable: false,
            failure: { contract_version: 1, failure_revision: "original-revision", incident_key: "own-device-incident",
                reason: { code: "cross_verification_required" }, available_actions: ["verify_own_session", "retry", "discard"] },
        } },
    } as TimelineEventData;
}
function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
}
async function click(label: string) {
    const button = [...document.querySelectorAll("button")].find((item) => item.textContent === label);
    expect(button, label).toBeDefined();
    await act(async () => { button!.click(); });
}
let controller: SendFailureRemediationController | null;
function Message({ event }: { event: TimelineEventData }) {
    controller = useSendFailureRemediation("client", "!room:example.test", event);
    return <SendFailureInlineActions event={event} clientId="client" roomId="!room:example.test"
        canDiscard canRetry isDiscarding={false} isRetrying={false} onDiscard={() => {}} onRetry={() => {}} />;
}

describe("Queued message through shared device setup", () => {
    let root: Root;
    let container: HTMLDivElement;
    let event: TimelineEventData;
    let state: SecurityState;
    let ports: SendFailureRemediationPorts;
    beforeEach(() => {
        vi.resetAllMocks();
        invalidateWorkspace();
        useClientStore.setState({ activeClientId: "client", clientIds: ["client", "B"], pendingSecuritySetup: null });
        resetRegisteredActiveWorkspaceState();
        useVerificationStore.getState().reset();
        state = newDevice;
        event = failedEvent();
        bridge.getSecurityState.mockImplementation(async () => state);
        bridge.getVerificationSessions.mockResolvedValue([]);
        bridge.recoverWithRecoveryKey.mockImplementation(async () => { state = ready; });
        bridge.requestSelfVerification.mockResolvedValue({ other_user_id: "@me:example.test", flow_id: "own-flow" });
        ports = {
            cancelVerification: vi.fn(), confirmVerification: vi.fn(), discardLegacy: vi.fn(),
            mismatchVerification: vi.fn(), resetIgnoredDeviceTrust: vi.fn(), retryLegacy: vi.fn(),
            resolveFailure: vi.fn<SendFailureRemediationPorts["resolveFailure"]>(async (_client, _room, _tx, _revision, _incident, _scope, action) =>
                action === "verify_own_session" ? { type: "device_setup_required" } : { type: "resolved", resolved_count: 1 }),
        };
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
        resetRegisteredActiveWorkspaceState();
        vi.useRealTimers();
    });
    async function render(events = [event]) {
        await act(async () => root.render(<>
            <input aria-label="Draft" data-command-target="composer-input" defaultValue="Keep my next draft" />
            <SendFailureRemediationCoordinator clientId="client" roomId="!room:example.test" events={events} ports={ports}>
                <Message event={event} />
            </SendFailureRemediationCoordinator>
            <SecuritySetupHost />
        </>));
    }
    async function open() { await render(); await click("Confirm this device"); }
    async function recover() {
        await click("Use recovery key");
        const input = document.querySelector<HTMLInputElement>('input[type="password"]')!;
        expect(input).not.toBeNull();
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "SYNTHETIC RECOVERY INPUT");
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await click("Use recovery key");
    }

    it("offers device and recovery choices, then resumes the same message once without requiring a saved key", async () => {
        await open();
        expect(document.body.textContent).toContain("Use another device");
        expect(document.body.textContent).toContain("I can't access my other devices");
        expect(bridge.requestSelfVerification).not.toHaveBeenCalled();
        await recover();
        expect(ports.resolveFailure).toHaveBeenCalledTimes(2);
        expect(ports.resolveFailure).toHaveBeenLastCalledWith("client", "!room:example.test", "original-transaction",
            "original-revision", "own-device-incident", "this_entry", "retry");
        expect(document.body.textContent).toContain("Save recovery key");
        expect(document.querySelector<HTMLInputElement>('[aria-label="Draft"]')!.value).toBe("Keep my next draft");
        await click("Later");
        expect(ports.resolveFailure).toHaveBeenCalledTimes(2);
        await vi.waitFor(() => expect(document.activeElement).toBe(container.querySelector('[aria-label="Draft"]')));
        expect(controller?.state.status).toBe("waiting_for_timeline_update");
        await render([]);
        expect(controller?.state.status).toBe("closed");
    });

    it("waits for a fresh SDK-ready projection after successful recovery", async () => {
        bridge.recoverWithRecoveryKey.mockResolvedValue(undefined);
        await open();
        await recover();
        expect(ports.resolveFailure).toHaveBeenCalledTimes(1);
        expect(controller?.state.status).toBe("setting_up_device");
    });

    it("keeps the original message continuation through details and Back", async () => {
        await open();
        await click("Security details");
        expect(controller?.state.status).toBe("setting_up_device");
        expect(ports.resolveFailure).toHaveBeenCalledTimes(1);
        await click("Back");
        expect(document.activeElement?.textContent).toBe("Security details");
        await recover();
        expect(ports.resolveFailure).toHaveBeenCalledTimes(2);
        expect(ports.resolveFailure).toHaveBeenLastCalledWith("client", "!room:example.test", "original-transaction",
            "original-revision", "own-device-incident", "this_entry", "retry");
    });

    it("continues observing readiness while details are open without moving focus", async () => {
        vi.useFakeTimers();
        await open();
        await click("Security details");
        const heading = document.activeElement;
        state = ready;
        await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
        expect(ports.resolveFailure).toHaveBeenCalledTimes(2);
        expect(document.querySelector("[role=dialog]")).not.toBeNull();
        expect(document.activeElement).toBe(heading);
        expect(document.querySelector("dl")?.textContent).toContain("This device is ready");
        await click("Back");
        expect(document.body.textContent).toContain("Save recovery key");
        expect(ports.resolveFailure).toHaveBeenCalledTimes(2);
    });

    it("does not resume after closing setup while its security check is pending", async () => {
        const check = deferred<SecurityState>();
        bridge.getSecurityState.mockReturnValue(check.promise);
        await open();
        await click("Close");
        await act(async () => { check.resolve(ready); });
        expect(ports.resolveFailure).toHaveBeenCalledTimes(1);
        expect(controller?.state.status).toBe("reviewing");
    });

    it.each(["discard", "remove", "revision", "account", "same-account"])("does not resume after %s while recovery is pending", async (change) => {
        const recovery = deferred<void>();
        bridge.recoverWithRecoveryKey.mockReturnValue(recovery.promise);
        await open();
        await recover();
        if (change === "discard") await act(async () => { await controller!.requestAction("discard"); });
        if (change === "remove") await render([]);
        if (change === "revision") {
            const changed = failedEvent();
            if (typeof changed.local_send_state === "object" && changed.local_send_state && "Error" in changed.local_send_state) {
                changed.local_send_state.Error.failure!.failure_revision = "changed-revision";
            }
            await render([changed]);
        }
        if (change === "account" || change === "same-account") {
            await act(async () => {
                invalidateWorkspace();
                resetRegisteredActiveWorkspaceState();
                useClientStore.setState({ activeClientId: change === "account" ? "B" : "client" });
            });
        }
        await act(async () => { state = ready; recovery.resolve(); });
        expect(vi.mocked(ports.resolveFailure).mock.calls.filter((call) => call[6] === "retry")).toHaveLength(0);
    });

    it("shows contacts and keeps persistent overrides secondary with cancellable confirmation", async () => {
        if (typeof event.local_send_state !== "object" || !event.local_send_state || !("Error" in event.local_send_state)) throw new Error("fixture");
        event.local_send_state.Error.failure!.reason = { code: "insecure_devices", affected: [{ user_id: "@contact:example.test", device_ids: ["UNSIGNED"] }] };
        event.local_send_state.Error.failure!.available_actions = ["retry", "ignore_device_trust_and_resend", "discard"];
        await render();
        expect(container.textContent).toContain("@contact:example.test");
        expect(container.textContent).toContain("UNSIGNED");
        expect(container.textContent).toContain("You cannot confirm their devices for them");
        expect(container.querySelector("details")!.open).toBe(false);
        await click("Ignore device warnings…");
        expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain("Future encrypted messages");
        expect(document.activeElement?.textContent).toBe("Cancel");
        await click("Cancel");
        expect(ports.resolveFailure).not.toHaveBeenCalled();
    });
    it("cancelling own-device verification suppresses done arriving during cancel", async () => {
        const cancellation = deferred<void>();
        bridge.cancelVerification.mockReturnValue(cancellation.promise);
        await open();
        await click("Use another device");
        const session = {
            client_id: "client", flow: { other_user_id: "@me:example.test", flow_id: "own-flow" },
            direction: "outgoing" as const, other_device_id: "OTHER", is_self_verification: true,
            room_id: null, event_id: null, sequence: 1,
            state: { phase: "ready" as const, supported_methods: ["m.sas.v1"], available_actions: ["cancel" as const] },
        };
        await act(async () => { useVerificationStore.getState().applySession(session); });
        await click("Close");
        expect(bridge.cancelVerification).toHaveBeenCalledTimes(1);
        await act(async () => {
            state = ready;
            useVerificationStore.getState().applySession({ ...session, sequence: 2, state: { phase: "done" } });
        });
        await act(async () => { cancellation.resolve(); });
        expect(vi.mocked(ports.resolveFailure).mock.calls.filter((call) => call[6] === "retry")).toHaveLength(0);
    });

    it("unmounting original message owner prevents late recovery retry", async () => {
        const recovery = deferred<void>();
        bridge.recoverWithRecoveryKey.mockReturnValue(recovery.promise);
        await open();
        await recover();
        await act(async () => { root.render(<SecuritySetupHost />); });
        await act(async () => { state = ready; recovery.resolve(); });
        expect(vi.mocked(ports.resolveFailure).mock.calls.filter((call) => call[6] === "retry")).toHaveLength(0);
    });

    it("own-device SAS confirmation and done still wait for fresh security readiness", async () => {
        await open();
        await click("Use another device");
        const session = {
            client_id: "client", flow: { other_user_id: "@me:example.test", flow_id: "own-flow" },
            direction: "outgoing" as const, other_device_id: "OTHER", is_self_verification: true,
            room_id: null, event_id: null, sequence: 1,
            state: { phase: "comparing_emojis" as const, emojis: [{ symbol: "🐶", description: "Dog" }], confirmed_by_us: false,
                available_actions: ["confirm" as const, "mismatch" as const, "cancel" as const] },
        };
        await act(async () => { useVerificationStore.getState().applySession(session); });
        await act(async () => { await useVerificationStore.getState().confirm("client", session.flow); });
        expect(bridge.confirmSasVerification).toHaveBeenCalledTimes(1);
        expect(ports.resolveFailure).toHaveBeenCalledTimes(1);
        const securityCheck = deferred<SecurityState>();
        bridge.getSecurityState.mockReturnValue(securityCheck.promise);
        await act(async () => { useVerificationStore.getState().applySession({ ...session, sequence: 2, state: { phase: "done" } }); });
        expect(ports.resolveFailure).toHaveBeenCalledTimes(1);
        await act(async () => { securityCheck.resolve(ready); });
        expect(ports.resolveFailure).toHaveBeenCalledTimes(2);
        expect(ports.resolveFailure).toHaveBeenLastCalledWith("client", "!room:example.test", "original-transaction",
            "original-revision", "own-device-incident", "this_entry", "retry");
    });

    it("does not resume if own-device SAS mismatch is pending when the SDK reports done", async () => {
        const cancellation = deferred<void>();
        bridge.mismatchSasVerification.mockReturnValue(cancellation.promise);
        await open();
        await click("Use another device");
        const session = {
            client_id: "client", flow: { other_user_id: "@me:example.test", flow_id: "own-flow" },
            direction: "outgoing" as const, other_device_id: "OTHER", is_self_verification: true,
            room_id: null, event_id: null, sequence: 1,
            state: { phase: "comparing_emojis" as const, emojis: [{ symbol: "🐶", description: "Dog" }], confirmed_by_us: false,
                available_actions: ["confirm" as const, "mismatch" as const, "cancel" as const] },
        };
        await act(async () => { useVerificationStore.getState().applySession(session); });
        await click("They Don't Match");
        expect(bridge.mismatchSasVerification).toHaveBeenCalledTimes(1);
        await act(async () => {
            state = ready;
            useVerificationStore.getState().applySession({ ...session, sequence: 2, state: { phase: "done" } });
        });
        await act(async () => { cancellation.resolve(); });
        expect(vi.mocked(ports.resolveFailure).mock.calls.filter((call) => call[6] === "retry")).toHaveLength(0);
    });

    it("keeps Back cancellation paused until explicit recovery confirms readiness", async () => {
        const cancellation = deferred<void>();
        bridge.cancelVerification.mockReturnValue(cancellation.promise);
        await open();
        await click("Use another device");
        const session = {
            client_id: "client", flow: { other_user_id: "@me:example.test", flow_id: "own-flow" },
            direction: "outgoing" as const, other_device_id: "OTHER", is_self_verification: true,
            room_id: null, event_id: null, sequence: 1,
            state: { phase: "ready" as const, supported_methods: ["m.sas.v1"], available_actions: ["cancel" as const] },
        };
        await act(async () => { useVerificationStore.getState().applySession(session); });
        await click("Back");
        expect(bridge.cancelVerification).toHaveBeenCalledTimes(1);
        await act(async () => {
            state = ready;
            useVerificationStore.getState().applySession({ ...session, sequence: 2, state: { phase: "done" } });
        });
        expect(ports.resolveFailure).toHaveBeenCalledTimes(1);
        await act(async () => { cancellation.resolve(); });
        expect(ports.resolveFailure).toHaveBeenCalledTimes(1);
        await recover();
        expect(ports.resolveFailure).toHaveBeenCalledTimes(2);
        expect(ports.resolveFailure).toHaveBeenLastCalledWith("client", "!room:example.test", "original-transaction",
            "original-revision", "own-device-incident", "this_entry", "retry");
    });
});
