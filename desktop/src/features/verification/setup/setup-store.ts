import { create } from "zustand";
import { useClientStore } from "@/stores/client-store";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import { workspaceGeneration } from "@/stores/workspace-generation";

export type SecuritySetupIntent = "overview" | "save_recovery" | "recover" | "replace_key" | "lost_devices";

export interface SecuritySetupRequest {
  id: number;
  clientId: string;
  generation: number;
  intent: SecuritySetupIntent;
  automatic: boolean;
  opener: HTMLElement | null;
  onDeviceReady?: () => void;
  onClose?: () => void;
}

// One presentation owner for login, settings, reminders, and remediation.
// Neither this store nor its requests contain trust decisions or secrets.
export const useSecuritySetupStore = create<{
  request: SecuritySetupRequest | null;
}>(() => ({ request: null }));

let nextRequestId = 0;
const readyRequests = new WeakSet<SecuritySetupRequest>();
const stoppedRequests = new WeakSet<SecuritySetupRequest>();

export function stopSecuritySetupContinuation(request: SecuritySetupRequest): void {
  if (!isCurrentSetup(request) || stoppedRequests.has(request)) return;
  stoppedRequests.add(request);
  request.onClose?.();
}

// A fresh SDK projection owns readiness. Saving recovery is a separate task.
export function reportSecuritySetupReady(request: SecuritySetupRequest): void {
  if (!isCurrentSetup(request) || readyRequests.has(request) || stoppedRequests.has(request)) return;
  readyRequests.add(request);
  request.onDeviceReady?.();
}

export function isCurrentSetup(request: SecuritySetupRequest): boolean {
  return useSecuritySetupStore.getState().request === request
    && workspaceGeneration() === request.generation
    && useClientStore.getState().activeClientId === request.clientId;
}

export function openSecuritySetup(
  clientId: string,
  intent: SecuritySetupIntent = "overview",
  automatic = false,
  returnFocus?: HTMLElement | null,
  callbacks?: Pick<SecuritySetupRequest, "onDeviceReady" | "onClose">,
): SecuritySetupRequest | null {
  if (useClientStore.getState().activeClientId !== clientId) return null;
  const current = useSecuritySetupStore.getState().request;
  if (current && isCurrentSetup(current)) return null;
  const request: SecuritySetupRequest = {
    id: ++nextRequestId,
    clientId,
    generation: workspaceGeneration(),
    intent,
    automatic,
    opener: returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    ...callbacks,
  };
  useSecuritySetupStore.setState({ request });
  return request;
}

export function closeSecuritySetup(request: SecuritySetupRequest): void {
  if (useSecuritySetupStore.getState().request === request) {
    stopSecuritySetupContinuation(request);
    useSecuritySetupStore.setState({ request: null });
  }
}

registerActiveWorkspaceResetter("security-setup", () => {
  useSecuritySetupStore.setState({ request: null });
});
