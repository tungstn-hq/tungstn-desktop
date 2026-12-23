// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QrLoginContinuation } from "@/generated/bindings";
import { reserveQrLoginPresentation, useClientStore } from "./client-store";
import { workspaceGeneration } from "./workspace-generation";

const bridge = vi.hoisted(() => ({ continueQrLogin: vi.fn(), getMyProfile: vi.fn(), logout: vi.fn() }));
vi.mock("@/core/bridge/qr-login", () => ({ continueQrLogin: bridge.continueQrLogin }));
vi.mock("@/core/bridge/profile", () => ({ getMyProfile: bridge.getMyProfile }));
vi.mock("@/core/bridge/auth", () => ({ logout: bridge.logout }));

function deferred() {
  let resolve!: (value: QrLoginContinuation) => void;
  const promise = new Promise<QrLoginContinuation>((yes) => { resolve = yes; });
  return { promise, resolve };
}
const current: QrLoginContinuation = { status: "current", client_id: "qr-account", newly_signed_in: true };

beforeEach(() => {
  useClientStore.getState().resetTransientAuthState();
  bridge.continueQrLogin.mockReset().mockResolvedValue(current);
  bridge.getMyProfile.mockReset().mockResolvedValue(null);
  bridge.logout.mockReset().mockRejectedValue(new Error("failed logout"));
  localStorage.clear();
  useClientStore.setState({ isLoggedIn: true, clientIds: ["existing", "other"], activeClientId: "existing",
    pendingSecuritySetup: null, myProfile: null, isLoading: false, error: null });
});

describe("QR account continuation", () => {
  it("selects the freshly reconciled account once and requests shared security setup", async () => {
    const ownership = reserveQrLoginPresentation();
    const before = workspaceGeneration();
    expect(await ownership.continueAccount("attempt")).toBe("continued");
    expect(bridge.continueQrLogin).toHaveBeenCalledExactlyOnceWith("attempt");
    expect(useClientStore.getState()).toMatchObject({ activeClientId: "qr-account", pendingSecuritySetup: "qr-account",
      clientIds: ["existing", "other", "qr-account"] });
    expect(workspaceGeneration()).toBeGreaterThan(before);
    expect(bridge.getMyProfile).toHaveBeenCalledExactlyOnceWith("qr-account");
    expect(await ownership.continueAccount("attempt")).toBe("cancelled");
    expect(bridge.continueQrLogin).toHaveBeenCalledOnce();
    ownership.release();
  });

  it("selects a duplicate's current session without repeating setup or resetting the same workspace", async () => {
    bridge.continueQrLogin.mockResolvedValue({ status: "current", client_id: "existing", newly_signed_in: false });
    const ownership = reserveQrLoginPresentation();
    const before = workspaceGeneration();
    expect(await ownership.continueAccount("duplicate")).toBe("continued");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
    expect(workspaceGeneration()).toBe(before);
    expect(bridge.getMyProfile).not.toHaveBeenCalled();
    ownership.release();
  });

  it.each(["release", "switch", "new auth", "unknown invalidation", "failed logout"])("ignores a late continuation after %s", async (reason) => {
    const reply = deferred();
    bridge.continueQrLogin.mockReturnValueOnce(reply.promise);
    const ownership = reserveQrLoginPresentation();
    const pending = ownership.continueAccount("attempt");
    if (reason === "release") ownership.release();
    else if (reason === "switch") await useClientStore.getState().switchAccount("other");
    else if (reason === "new auth") useClientStore.getState().resetTransientAuthState();
    else if (reason === "unknown invalidation") useClientStore.getState().applySessionInvalidated("qr-account", true, "expired");
    else await expect(useClientStore.getState().logout("existing")).rejects.toThrow("failed logout");
    reply.resolve(current);
    expect(await pending).toBe("cancelled");
    expect(useClientStore.getState().clientIds).not.toContain("qr-account");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
    ownership.release();
  });

  it.each([null, {}, { status: "unknown" }, { status: "unavailable" },
    { status: "current", client_id: "" }, { status: "current", client_id: "qr-account" },
    { status: "current", client_id: "qr-account", newly_signed_in: "true" },
  ])("does not adopt from an unavailable or malformed response %j", async (response) => {
    bridge.continueQrLogin.mockResolvedValue(response);
    const ownership = reserveQrLoginPresentation();
    expect(await ownership.continueAccount("attempt")).toBe("unavailable");
    expect(useClientStore.getState().activeClientId).toBe("existing");
    expect(useClientStore.getState().pendingSecuritySetup).toBeNull();
    ownership.release();
  });
});
