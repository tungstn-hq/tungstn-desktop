import { create } from "zustand";
import i18next from "i18next";
import { workspaceGeneration } from "@/stores/workspace-generation";
import * as verificationBridge from "@/core/bridge/verification";
import type {
  VerificationAction,
  VerificationFlowRef,
  VerificationSession,
  VerificationSessionState,
} from "@/core/types";

export type InteractiveVerificationState = Extract<
  VerificationSessionState,
  { phase: "requested" | "ready" | "comparing_emojis" }
>;

export function verificationFlowKey(flow: VerificationFlowRef): string {
  return JSON.stringify([flow.other_user_id, flow.flow_id]);
}

export function verificationSessionKey(
  clientId: string,
  flow: VerificationFlowRef,
): string {
  return JSON.stringify([clientId, flow.other_user_id, flow.flow_id]);
}

export function verificationSessionPhase(
  session: VerificationSession,
): VerificationSessionState["phase"] {
  return session.state.phase;
}

export function isVerificationTerminal(session: VerificationSession): boolean {
  switch (session.state.phase) {
    case "requested":
    case "ready":
    case "comparing_emojis":
      return false;
    case "done":
    case "cancelled":
    case "expired":
    case "failed":
      return true;
  }
}

export function canPerformVerificationAction(
  session: VerificationSession,
  action: VerificationAction,
): boolean {
  switch (session.state.phase) {
    case "requested":
    case "ready":
    case "comparing_emojis":
      return session.state.available_actions.includes(action);
    case "done":
    case "cancelled":
    case "expired":
    case "failed":
      return false;
  }
}

export function verificationInteractiveState(
  session: VerificationSession | null,
): InteractiveVerificationState | null {
  if (!session) return null;
  switch (session.state.phase) {
    case "requested":
    case "ready":
    case "comparing_emojis":
      return session.state;
    case "done":
    case "cancelled":
    case "expired":
    case "failed":
      return null;
  }
}

function sameFlow(left: VerificationFlowRef, right: VerificationFlowRef): boolean {
  return left.other_user_id === right.other_user_id && left.flow_id === right.flow_id;
}

export function findVerificationSession(
  sessions: readonly VerificationSession[] | undefined,
  flow: VerificationFlowRef,
): VerificationSession | null {
  return sessions?.find((session) => sameFlow(session.flow, flow)) ?? null;
}

function upsertSession(
  sessions: VerificationSession[],
  session: VerificationSession,
): VerificationSession[] {
  return [
    ...sessions.filter((current) => !sameFlow(current.flow, session.flow)),
    session,
  ].sort((left, right) => left.sequence - right.sequence);
}

function firstInteractiveFlow(sessions: VerificationSession[]): string | null {
  const session = sessions.find((candidate) => !isVerificationTerminal(candidate));
  return session ? verificationFlowKey(session.flow) : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface VerificationState {
  sessionsByClient: Record<string, VerificationSession[]>;
  activeFlowByClient: Record<string, string | null>;
  pendingActions: Record<string, boolean>;
  actionErrors: Record<string, string | null>;
  hydratingByClient: Record<string, boolean>;

  reset: () => void;
  hydrate: (clientId: string) => Promise<void>;
  applySession: (session: VerificationSession) => void;
  removeClient: (clientId: string) => void;
  dismiss: (clientId: string, flow: VerificationFlowRef) => void;

  requestSelfVerification: (clientId: string) => Promise<VerificationFlowRef>;
  requestDeviceVerification: (
    clientId: string,
    deviceId: string,
  ) => Promise<VerificationFlowRef>;
  requestUserVerification: (
    clientId: string,
    userId: string,
  ) => Promise<VerificationFlowRef>;
  accept: (clientId: string, flow: VerificationFlowRef) => Promise<void>;
  confirm: (clientId: string, flow: VerificationFlowRef) => Promise<void>;
  mismatch: (clientId: string, flow: VerificationFlowRef) => Promise<void>;
  cancel: (clientId: string, flow: VerificationFlowRef) => Promise<void>;
}

export const useVerificationStore = create<VerificationState>((set, get) => {
  const eventRevisionBySession = new Map<string, number>();
  const hydrationRequests = new Map<string, object>();
  const actionRequests = new Map<string, {
    isCurrent: () => boolean;
    kind: VerificationAction;
    promise: Promise<void>;
  }>();
  let resetRevision = 0;
  const clientRevisions = new Map<string, number>();
  const captureScope = (clientId: string) => {
    const generation = workspaceGeneration();
    const reset = resetRevision;
    const client = clientRevisions.get(clientId);
    return () => generation === workspaceGeneration()
      && reset === resetRevision && client === clientRevisions.get(clientId);
  };

  const runAction = (
    clientId: string,
    flow: VerificationFlowRef,
    kind: VerificationAction,
    action: () => Promise<void>,
  ): Promise<void> => {
    const key = verificationSessionKey(clientId, flow);
    const scopeCurrent = captureScope(clientId);
    const previous = actionRequests.get(key);
    if (previous?.isCurrent()) {
      if (previous.kind === kind) return previous.promise;
      // Never report a skipped cancellation as successful: callers may leave
      // the flow only after the SDK has actually accepted that action.
      const message = i18next.t("verification.action.busy", {
        defaultValue: "Another device confirmation action is still finishing. Wait, then try again.",
      });
      set((state) => ({ actionErrors: { ...state.actionErrors, [key]: message } }));
      return Promise.reject(new Error(message));
    }
    let resolveAction!: () => void;
    let rejectAction!: (error: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveAction = resolve;
      rejectAction = reject;
    });
    // Publish the real pending promise before notifying synchronous subscribers.
    const request = { isCurrent: scopeCurrent, kind, promise };
    actionRequests.set(key, request);
    const isCurrent = () => scopeCurrent() && actionRequests.get(key) === request;
    set((state) => ({
      pendingActions: { ...state.pendingActions, [key]: true },
      actionErrors: { ...state.actionErrors, [key]: null },
    }));
    void (async () => {
      try {
        if (isCurrent()) await action();
        resolveAction();
      } catch (error) {
        if (isCurrent()) set((state) => ({
          actionErrors: { ...state.actionErrors, [key]: errorMessage(error) },
        }));
        rejectAction(error);
      } finally {
        if (isCurrent()) {
          actionRequests.delete(key);
          set((state) => ({ pendingActions: { ...state.pendingActions, [key]: false } }));
        }
      }
    })();
    return promise;
  };

  const trackOutgoing = async (
    clientId: string,
    request: () => Promise<VerificationFlowRef>,
  ): Promise<VerificationFlowRef> => {
    const isCurrent = captureScope(clientId);
    const flow = await request();
    if (!isCurrent()) return flow;
    // The request has committed. Retain its flow even if this read fails so
    // callers can restore it instead of inadvertently creating another request.
    void get().hydrate(clientId).catch(() => undefined);
    return flow;
  };

  return {
    sessionsByClient: {},
    activeFlowByClient: {},
    pendingActions: {},
    actionErrors: {},
    hydratingByClient: {},

    reset: () => {
      resetRevision += 1;
      clientRevisions.clear();
      hydrationRequests.clear();
      actionRequests.clear();
      eventRevisionBySession.clear();
      set({
        sessionsByClient: {},
        activeFlowByClient: {},
        pendingActions: {},
        actionErrors: {},
        hydratingByClient: {},
      });
    },

    hydrate: async (clientId) => {
      const isCurrent = captureScope(clientId);
      const request = {};
      hydrationRequests.set(clientId, request);
      set((state) => ({ hydratingByClient: { ...state.hydratingByClient, [clientId]: true } }));
      const revisionsAtStart = new Map(eventRevisionBySession);
      try {
        const sessions = await verificationBridge.getVerificationSessions(clientId);
        if (!isCurrent() || hydrationRequests.get(clientId) !== request) return;
        set((state) => {
          // Events delivered while the command was in flight are newer than its
          // snapshot and therefore win for the same SDK flow.
          const merged = (state.sessionsByClient[clientId] ?? []).reduce(
            (current, existing) => {
              const key = verificationSessionKey(clientId, existing.flow);
              const changedDuringHydration =
                (eventRevisionBySession.get(key) ?? 0)
                !== (revisionsAtStart.get(key) ?? 0);
              return changedDuringHydration
                ? upsertSession(current, existing)
                : current;
            },
            sessions,
          );
          const active = state.activeFlowByClient[clientId]
            ?? firstInteractiveFlow(merged);
          return {
            sessionsByClient: {
              ...state.sessionsByClient,
              [clientId]: merged,
            },
            activeFlowByClient: {
              ...state.activeFlowByClient,
              [clientId]: active,
            },
          };
        });
      } finally {
        if (isCurrent() && hydrationRequests.get(clientId) === request) {
          set((state) => ({ hydratingByClient: { ...state.hydratingByClient, [clientId]: false } }));
        }
      }
    },

    applySession: (session) => {
      const key = verificationSessionKey(session.client_id, session.flow);
      eventRevisionBySession.set(
        key,
        (eventRevisionBySession.get(key) ?? 0) + 1,
      );
      set((state) => {
        const sessions = upsertSession(
          state.sessionsByClient[session.client_id] ?? [],
          session,
        );
        const active = state.activeFlowByClient[session.client_id]
          ?? firstInteractiveFlow(sessions);
        return {
          sessionsByClient: {
            ...state.sessionsByClient,
            [session.client_id]: sessions,
          },
          activeFlowByClient: {
            ...state.activeFlowByClient,
            [session.client_id]: active,
          },
        };
      });
    },

    removeClient: (clientId) => {
      clientRevisions.set(clientId, (clientRevisions.get(clientId) ?? 0) + 1);
      hydrationRequests.delete(clientId);
      for (const key of actionRequests.keys()) {
        if ((JSON.parse(key) as [string, string, string])[0] === clientId) actionRequests.delete(key);
      }
      for (const key of eventRevisionBySession.keys()) {
        const [keyClientId] = JSON.parse(key) as [string, string, string];
        if (keyClientId === clientId) eventRevisionBySession.delete(key);
      }
      set((state) => {
        const sessionsByClient = { ...state.sessionsByClient };
        const activeFlowByClient = { ...state.activeFlowByClient };
        const hydratingByClient = { ...state.hydratingByClient };
        delete sessionsByClient[clientId];
        delete activeFlowByClient[clientId];
        delete hydratingByClient[clientId];

        const pendingActions = Object.fromEntries(
          Object.entries(state.pendingActions).filter(([key]) => {
            const parsed = JSON.parse(key) as [string, string, string];
            return parsed[0] !== clientId;
          }),
        );
        const actionErrors = Object.fromEntries(
          Object.entries(state.actionErrors).filter(([key]) => {
            const parsed = JSON.parse(key) as [string, string, string];
            return parsed[0] !== clientId;
          }),
        );
        return {
          sessionsByClient,
          activeFlowByClient,
          hydratingByClient,
          pendingActions,
          actionErrors,
        };
      });
    },

    dismiss: (clientId, flow) => {
      set((state) => {
        if (state.activeFlowByClient[clientId] !== verificationFlowKey(flow)) {
          return state;
        }
        const sessions = state.sessionsByClient[clientId] ?? [];
        const next = sessions.find(
          (candidate) =>
            !sameFlow(candidate.flow, flow)
            && !isVerificationTerminal(candidate),
        );
        return {
          activeFlowByClient: {
            ...state.activeFlowByClient,
            [clientId]: next ? verificationFlowKey(next.flow) : null,
          },
        };
      });
    },

    requestSelfVerification: (clientId) =>
      trackOutgoing(
        clientId,
        () => verificationBridge.requestSelfVerification(clientId),
      ),
    requestDeviceVerification: (clientId, deviceId) =>
      trackOutgoing(
        clientId,
        () => verificationBridge.requestDeviceVerification(clientId, deviceId),
      ),
    requestUserVerification: (clientId, userId) =>
      trackOutgoing(
        clientId,
        () => verificationBridge.requestUserVerification(clientId, userId),
      ),
    accept: (clientId, flow) =>
      runAction(
        clientId,
        flow,
        "accept",
        () => verificationBridge.acceptVerification(clientId, flow),
      ),
    confirm: (clientId, flow) =>
      runAction(
        clientId,
        flow,
        "confirm",
        () => verificationBridge.confirmSasVerification(clientId, flow),
      ),
    mismatch: (clientId, flow) =>
      runAction(
        clientId,
        flow,
        "mismatch",
        () => verificationBridge.mismatchSasVerification(clientId, flow),
      ),
    cancel: (clientId, flow) =>
      runAction(
        clientId,
        flow,
        "cancel",
        () => verificationBridge.cancelVerification(clientId, flow),
      ),
  };
});

export function selectVerificationSession(
  state: VerificationState,
  clientId: string,
  flow: VerificationFlowRef,
): VerificationSession | null {
  return findVerificationSession(state.sessionsByClient[clientId], flow);
}

export function selectActiveVerificationSession(
  state: VerificationState,
  clientId: string | null,
): VerificationSession | null {
  if (!clientId) return null;
  const active = state.activeFlowByClient[clientId];
  if (!active) return null;
  return (
    state.sessionsByClient[clientId]?.find(
      (session) => verificationFlowKey(session.flow) === active,
    ) ?? null
  );
}
