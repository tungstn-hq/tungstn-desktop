// @vitest-environment happy-dom

import { createElement, type ReactElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VerificationSession } from "@/core/types";

const toastMocks = vi.hoisted(() => ({
  custom: vi.fn(),
  dismiss: vi.fn(),
}));

const bridge = vi.hoisted(() => ({
  getVerificationSessions: vi.fn(),
  requestSelfVerification: vi.fn(),
  requestDeviceVerification: vi.fn(),
  requestUserVerification: vi.fn(),
  acceptVerification: vi.fn(),
  confirmSasVerification: vi.fn(),
  mismatchSasVerification: vi.fn(),
  cancelVerification: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: toastMocks }));
vi.mock("@/core/bridge/verification", () => bridge);
vi.mock("@/stores/client-store", () => ({
  useClientStore: <T,>(
    selector: (state: { activeClientId: string }) => T,
  ) => selector({ activeClientId: "client" }),
}));

import { useVerificationStore } from "../state/verification-store";
import { VerificationHost } from "./verification-host";

function incomingSession(): VerificationSession {
  return {
    client_id: "client",
    flow: {
      other_user_id: "@bob:example.org",
      flow_id: "FLOW",
    },
    direction: "incoming",
    other_device_id: "BOB",
    is_self_verification: false,
    room_id: null,
    event_id: null,
    state: {
      phase: "requested",
      supported_methods: ["m.sas.v1"],
      available_actions: ["accept", "cancel"],
    },
    sequence: 1,
  };
}

describe("VerificationHost", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useVerificationStore.getState().reset();
    for (const mock of Object.values(bridge)) mock.mockReset();
    toastMocks.custom.mockReset();
    toastMocks.dismiss.mockReset();
    bridge.acceptVerification.mockResolvedValue(undefined);
    bridge.cancelVerification.mockResolvedValue(undefined);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });

  it("presents incoming requests as a toast, then opens the shared dialog", async () => {
    const requested = incomingSession();
    bridge.getVerificationSessions.mockResolvedValue([requested]);
    useVerificationStore.getState().applySession(requested);

    await act(async () => {
      root.render(createElement(VerificationHost));
    });

    await vi.waitFor(() => {
      expect(toastMocks.custom).toHaveBeenCalled();
    });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    const toastRenderer = toastMocks.custom.mock.calls.at(-1)?.[0] as
      | (() => ReactElement<{ onAccept: () => void }>)
      | undefined;
    const toastOptions = toastMocks.custom.mock.calls.at(-1)?.[1];
    expect(toastOptions).toMatchObject({
      id: "verification:client:@bob:example.org:FLOW",
      duration: Infinity,
    });

    await act(async () => { toastRenderer?.().props.onAccept(); });
    await vi.waitFor(() => {
      expect(bridge.acceptVerification).toHaveBeenCalledWith(
        "client",
        requested.flow,
      );
    });

    const ready: VerificationSession = {
      ...requested,
      state: {
        phase: "ready",
        supported_methods: ["m.sas.v1"],
        available_actions: ["cancel"],
      },
    };
    bridge.getVerificationSessions.mockResolvedValue([ready]);
    await act(async () => {
      useVerificationStore.getState().applySession(ready);
    });

    await vi.waitFor(() => {
      const dialog = document.body.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain("Verify identity");
      expect(toastMocks.dismiss).toHaveBeenCalledWith(
        "verification:client:@bob:example.org:FLOW",
      );

      const cancelButton = Array.from(
        dialog?.querySelectorAll("button") ?? [],
      ).find((button) => button.textContent === "Cancel");
      expect(cancelButton).toBeDefined();
      expect(cancelButton?.parentElement?.className).toContain("border-t");
    });
  });
});
