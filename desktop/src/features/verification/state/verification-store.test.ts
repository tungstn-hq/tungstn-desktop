import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VerificationSession } from "@/core/types";
import { invalidateWorkspace } from "@/stores/workspace-generation";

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

vi.mock("@/core/bridge/verification", () => bridge);

import {
  canPerformVerificationAction,
  isVerificationTerminal,
  selectActiveVerificationSession,
  useVerificationStore,
  verificationSessionPhase,
  verificationSessionKey,
} from "./verification-store";

function session(
  clientId: string,
  flowId: string,
  sequence: number,
  overrides: Partial<VerificationSession> = {},
): VerificationSession {
  return {
    client_id: clientId,
    flow: {
      other_user_id: "@alice:example.org",
      flow_id: flowId,
    },
    direction: "incoming",
    other_device_id: "ALICE",
    is_self_verification: true,
    room_id: null,
    event_id: null,
    state: {
      phase: "requested",
      supported_methods: ["m.sas.v1"],
      available_actions: ["accept", "cancel"],
    },
    sequence,
    ...overrides,
  };
}

beforeEach(() => {
  useVerificationStore.getState().reset();
  for (const mock of Object.values(bridge)) mock.mockReset();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("verification store", () => {
  it("keeps the flow of an accepted request when the following hydration fails", async () => {
    const flow = session("client", "accepted", 1).flow;
    bridge.requestDeviceVerification.mockResolvedValue(flow);
    bridge.getVerificationSessions.mockRejectedValue(new Error("offline"));
    await expect(useVerificationStore.getState().requestDeviceVerification("client", "OTHER"))
      .resolves.toEqual(flow);
    expect(bridge.requestDeviceVerification).toHaveBeenCalledTimes(1);
    bridge.getVerificationSessions.mockResolvedValue([session("client", "accepted", 1)]);
    await useVerificationStore.getState().hydrate("client");
    expect(selectActiveVerificationSession(useVerificationStore.getState(), "client")?.flow).toEqual(flow);
  });

  it("does not let an older hydration replace a newer snapshot", async () => {
    const older = deferred<VerificationSession[]>();
    const newer = session("client", "newer", 2);
    bridge.getVerificationSessions.mockReturnValueOnce(older.promise).mockResolvedValueOnce([newer]);
    const first = useVerificationStore.getState().hydrate("client");
    await useVerificationStore.getState().hydrate("client");
    older.resolve([session("client", "older", 1)]);
    await first;
    expect(useVerificationStore.getState().sessionsByClient.client).toEqual([newer]);
  });

  it.each(["reset", "removeClient"] as const)("invalidates hydration and outgoing requests after %s without a workspace bump", async (operation) => {
    const read = deferred<VerificationSession[]>();
    const outgoing = deferred<VerificationSession["flow"]>();
    bridge.getVerificationSessions.mockReturnValue(read.promise);
    bridge.requestSelfVerification.mockReturnValue(outgoing.promise);
    const hydration = useVerificationStore.getState().hydrate("client");
    const request = useVerificationStore.getState().requestSelfVerification("client");
    const state = useVerificationStore.getState();
    if (operation === "reset") {
      state.reset();
    } else {
      state.removeClient("client");
    }
    read.resolve([session("client", "old", 1)]);
    outgoing.resolve(session("client", "old-outgoing", 2).flow);
    await Promise.all([hydration, request]);
    expect(useVerificationStore.getState().sessionsByClient.client).toBeUndefined();
    expect(bridge.getVerificationSessions).toHaveBeenCalledTimes(1);
  });

  it.each(["reset", "removeClient", "generation"] as const)("ignores a stale action failure and finally after %s", async (operation) => {
    const old = deferred<void>();
    const current = deferred<void>();
    bridge.confirmSasVerification.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const flow = session("client", "flow", 1).flow;
    const key = verificationSessionKey("client", flow);
    const first = useVerificationStore.getState().confirm("client", flow);
    const firstResult = expect(first).rejects.toThrow("old failure");
    const state = useVerificationStore.getState();
    if (operation === "reset") state.reset();
    else if (operation === "removeClient") state.removeClient("client");
    else invalidateWorkspace();
    const second = useVerificationStore.getState().confirm("client", flow);
    old.reject(new Error("old failure"));
    await firstResult;
    expect(bridge.confirmSasVerification).toHaveBeenCalledTimes(2);
    expect(useVerificationStore.getState().pendingActions[key]).toBe(true);
    expect(useVerificationStore.getState().actionErrors[key]).toBeNull();
    current.resolve();
    await second;
    expect(useVerificationStore.getState().pendingActions[key]).toBe(false);
  });

  it("does not resurrect pending/error entries after removal", async () => {
    const pending = deferred<void>();
    bridge.cancelVerification.mockReturnValue(pending.promise);
    const action = useVerificationStore.getState().cancel("client", session("client", "flow", 1).flow);
    const result = expect(action).rejects.toThrow("offline");
    useVerificationStore.getState().removeClient("client");
    pending.reject(new Error("offline"));
    await result;
    expect(useVerificationStore.getState().pendingActions).toEqual({});
    expect(useVerificationStore.getState().actionErrors).toEqual({});
  });

  it("serializes actions for one flow while allowing a different flow", async () => {
    const pending = deferred<void>();
    bridge.confirmSasVerification.mockReturnValue(pending.promise);
    const first = useVerificationStore.getState().confirm("client", session("client", "one", 1).flow);
    const duplicate = useVerificationStore.getState().confirm("client", session("client", "one", 1).flow);
    expect(duplicate).toBe(first);
    const second = useVerificationStore.getState().confirm("client", session("client", "two", 2).flow);
    expect(bridge.confirmSasVerification).toHaveBeenCalledTimes(2);
    pending.resolve();
    await Promise.all([first, second]);
  });

  it("rejects conflicting cancellation without pretending it has completed", async () => {
    const pending = deferred<void>();
    bridge.confirmSasVerification.mockReturnValue(pending.promise);
    const flow = session("client", "flow", 1).flow;
    const first = useVerificationStore.getState().confirm("client", flow);
    await expect(useVerificationStore.getState().cancel("client", flow)).rejects.toThrow("still finishing");
    const key = verificationSessionKey("client", flow);
    expect(bridge.cancelVerification).not.toHaveBeenCalled();
    expect(useVerificationStore.getState().pendingActions[key]).toBe(true);
    expect(useVerificationStore.getState().actionErrors[key]).toContain("still finishing");
    pending.resolve();
    await first;
  });

  it("shares the real pending result with a synchronous subscriber's duplicate", async () => {
    const pending = deferred<void>();
    bridge.confirmSasVerification.mockReturnValue(pending.promise);
    const flow = session("client", "flow", 1).flow;
    const key = verificationSessionKey("client", flow);
    let duplicate: Promise<void> | undefined;
    const unsubscribe = useVerificationStore.subscribe((state) => {
      if (state.pendingActions[key] && !duplicate) duplicate = state.confirm("client", flow);
    });
    const first = useVerificationStore.getState().confirm("client", flow);
    unsubscribe();
    expect(duplicate).toBe(first);
    expect(bridge.confirmSasVerification).toHaveBeenCalledTimes(1);
    let settled = false;
    const result = Promise.allSettled([first, duplicate!]).then((results) => { settled = true; return results; });
    await Promise.resolve();
    expect(settled).toBe(false);
    pending.reject(new Error("confirmation rejected"));
    expect((await result).map((entry) => entry.status)).toEqual(["rejected", "rejected"]);
  });

  it("returns an accepted flow before its hydration finishes", async () => {
    const pending = deferred<VerificationSession[]>();
    const flow = session("client", "accepted", 1).flow;
    bridge.getVerificationSessions.mockReturnValue(pending.promise);
    bridge.requestSelfVerification.mockResolvedValue(flow);
    await expect(useVerificationStore.getState().requestSelfVerification("client")).resolves.toEqual(flow);
    pending.resolve([]);
  });

  it("does not hydrate an old verification response into a later workspace generation", async () => {
    let resolve!: (sessions: VerificationSession[]) => void;
    bridge.getVerificationSessions.mockReturnValue(new Promise<VerificationSession[]>((done) => { resolve = done; }));
    const pending = useVerificationStore.getState().hydrate("client");
    invalidateWorkspace();
    const current = session("client", "new-flow", 2);
    useVerificationStore.getState().applySession(current);
    resolve([session("client", "old-flow", 1)]);
    await pending;
    expect(useVerificationStore.getState().sessionsByClient.client).toEqual([current]);
  });

  it("deduplicates flows and isolates queues by client", () => {
    const first = session("client-a", "flow-a", 1);
    const updated = session("client-a", "flow-a", 1, {
      state: {
        phase: "ready",
        supported_methods: ["m.sas.v1"],
        available_actions: ["cancel"],
      },
    });
    const otherClient = session("client-b", "flow-b", 1);

    useVerificationStore.getState().applySession(first);
    useVerificationStore.getState().applySession(updated);
    useVerificationStore.getState().applySession(otherClient);

    expect(useVerificationStore.getState().sessionsByClient["client-a"]).toEqual([updated]);
    expect(
      selectActiveVerificationSession(useVerificationStore.getState(), "client-a"),
    ).toEqual(updated);
    expect(
      selectActiveVerificationSession(useVerificationStore.getState(), "client-b"),
    ).toEqual(otherClient);
  });

  it("keeps a terminal flow visible until dismissal, then advances the queue", () => {
    const first = session("client", "flow-1", 1);
    const second = session("client", "flow-2", 2);
    useVerificationStore.getState().applySession(first);
    useVerificationStore.getState().applySession(second);
    useVerificationStore.getState().applySession({
      ...first,
      state: {
        phase: "cancelled",
        cancellation: {
          code: "m.user",
          reason: "Cancelled remotely",
          cancelled_by_us: false,
        },
      },
    });

    expect(
      selectActiveVerificationSession(
        useVerificationStore.getState(),
        "client",
      )?.state.phase,
    ).toBe("cancelled");

    useVerificationStore.getState().dismiss("client", first.flow);
    expect(
      selectActiveVerificationSession(useVerificationStore.getState(), "client")?.flow.flow_id,
    ).toBe("flow-2");
  });

  it("preserves SDK-projected expiry until dismissal", () => {
    const requested = session("client", "expired-flow", 1);
    const expired = session("client", "expired-flow", 1, {
      state: {
        phase: "expired",
        cancellation: {
          code: "m.timeout",
          reason: "Timed out",
          cancelled_by_us: false,
        },
      },
    });
    const queued = session("client", "queued-flow", 2);

    useVerificationStore.getState().applySession(requested);
    useVerificationStore.getState().applySession(queued);
    useVerificationStore.getState().applySession(expired);

    expect(
      selectActiveVerificationSession(useVerificationStore.getState(), "client"),
    ).toEqual(expired);

    useVerificationStore.getState().dismiss("client", expired.flow);
    expect(
      selectActiveVerificationSession(useVerificationStore.getState(), "client"),
    ).toEqual(queued);
  });

  it("hydrates missed state without overwriting an event delivered in flight", async () => {
    let resolveSnapshot!: (sessions: VerificationSession[]) => void;
    bridge.getVerificationSessions.mockReturnValue(
      new Promise<VerificationSession[]>((resolve) => {
        resolveSnapshot = resolve;
      }),
    );

    const hydration = useVerificationStore.getState().hydrate("client");
    const live = session("client", "flow", 1, {
      state: {
        phase: "comparing_emojis",
        emojis: [{ symbol: "🐶", description: "Dog" }],
        confirmed_by_us: false,
        available_actions: ["confirm", "mismatch", "cancel"],
      },
    });
    useVerificationStore.getState().applySession(live);
    resolveSnapshot([session("client", "flow", 1)]);
    await hydration;

    expect(useVerificationStore.getState().sessionsByClient.client).toEqual([live]);
  });

  it("retains actionable errors and routes mismatch separately from cancellation", async () => {
    const current = session("client", "flow", 1, {
      state: {
        phase: "comparing_emojis",
        emojis: [{ symbol: "🐶", description: "Dog" }],
        confirmed_by_us: false,
        available_actions: ["confirm", "mismatch", "cancel"],
      },
    });
    useVerificationStore.getState().applySession(current);
    bridge.mismatchSasVerification.mockRejectedValue(new Error("flow expired"));

    await expect(
      useVerificationStore.getState().mismatch("client", current.flow),
    ).rejects.toThrow("flow expired");

    const key = verificationSessionKey("client", current.flow);
    expect(useVerificationStore.getState().actionErrors[key]).toBe("flow expired");
    expect(useVerificationStore.getState().sessionsByClient.client).toEqual([current]);
    expect(bridge.cancelVerification).not.toHaveBeenCalled();
  });

  it("retains accept and decline errors without mutating SDK-projected state", async () => {
    const current = session("client", "flow", 1);
    useVerificationStore.getState().applySession(current);
    bridge.acceptVerification.mockRejectedValue(new Error("accept failed"));
    bridge.cancelVerification.mockRejectedValue(new Error("decline failed"));

    await expect(
      useVerificationStore.getState().accept("client", current.flow),
    ).rejects.toThrow("accept failed");
    expect(
      useVerificationStore.getState().actionErrors[
        verificationSessionKey("client", current.flow)
      ],
    ).toBe("accept failed");

    await expect(
      useVerificationStore.getState().cancel("client", current.flow),
    ).rejects.toThrow("decline failed");
    expect(
      useVerificationStore.getState().actionErrors[
        verificationSessionKey("client", current.flow)
      ],
    ).toBe("decline failed");
    expect(useVerificationStore.getState().sessionsByClient.client).toEqual([current]);
  });

  it("uses the generated state union and SDK-projected actions exhaustively", () => {
    const requested = session("client", "flow", 1);
    const done = session("client", "flow", 1, {
      state: { phase: "done" },
    });

    expect(verificationSessionPhase(requested)).toBe("requested");
    expect(isVerificationTerminal(requested)).toBe(false);
    expect(canPerformVerificationAction(requested, "accept")).toBe(true);
    expect(isVerificationTerminal(done)).toBe(true);
    expect(canPerformVerificationAction(done, "cancel")).toBe(false);
  });
});
