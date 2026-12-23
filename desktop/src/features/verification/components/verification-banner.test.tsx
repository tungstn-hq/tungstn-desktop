// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityState } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { VerificationBanner } from "./verification-banner";

const bridgeMocks = vi.hoisted(() => ({ getSecurityState: vi.fn() }));
vi.mock("@/core/bridge/verification", () => ({
  getSecurityState: (clientId: string) => bridgeMocks.getSecurityState(clientId),
}));

const verified: SecurityState = {
  device_verification: "verified",
  can_verify_with_another_device: true,
  cross_signing_identity_exists: true,
  cross_signing_private_keys: "complete",
  recovery: "enabled",
  backup: "enabled",
  remote_backup: "present",
  recovery_setup: "change_key",
};

const unverified: SecurityState = {
  ...verified,
  device_verification: "unverified",
};

describe("VerificationBanner", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    bridgeMocks.getSecurityState.mockReset();
    bridgeMocks.getSecurityState.mockResolvedValue(verified);
    useClientStore.setState({
      isLoggedIn: true,
      clientIds: ["client"],
      activeClientId: "client",
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
  });

  it("uses the generated SDK security state and stays hidden when healthy", async () => {
    await act(async () => {
      root.render(createElement(VerificationBanner, { onVerifyClick: vi.fn() }));
    });
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(bridgeMocks.getSecurityState).toHaveBeenCalledWith("client");
    expect(container.textContent).toBe("");
  });

  it("offers session verification when another device can verify it", async () => {
    bridgeMocks.getSecurityState.mockResolvedValue(unverified);
    await act(async () => {
      root.render(createElement(VerificationBanner, { onVerifyClick: vi.fn() }));
    });
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Confirm this device");
  });
});
