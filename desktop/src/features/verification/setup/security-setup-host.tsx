import { useEffect } from "react";
import { useClientStore } from "@/stores/client-store";
import { workspaceGeneration } from "@/stores/workspace-generation";
import { SecuritySetupDialog } from "./security-setup-dialog";
import { openSecuritySetup, useSecuritySetupStore } from "./setup-store";

export function useSecuritySetupOpen(): boolean {
  return useSecuritySetupStore((state) => state.request !== null);
}

export function SecuritySetupHost() {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const pending = useClientStore((state) => state.pendingSecuritySetup);
  const request = useSecuritySetupStore((state) => state.request);
  useEffect(() => {
    if (!pending || pending !== activeClientId) return;
    // Consume once, including StrictMode/remount. Session restoration never
    // creates this request; reminders/settings remain discoverable instead.
    useClientStore.setState({ pendingSecuritySetup: null });
    openSecuritySetup(pending, "overview", true);
  }, [activeClientId, pending]);
  if (!request || request.clientId !== activeClientId
    || request.generation !== workspaceGeneration()) return null;
  return <SecuritySetupDialog key={request.id} request={request} />;
}
