import { useCallback, useEffect, useRef } from "react";
import { useClientStore } from "@/stores/client-store";
import { workspaceGeneration } from "@/stores/workspace-generation";

// A mounted settings task belongs to one account and workspace generation.
// Check before dispatch as well as after awaits: even a retained callback must
// not acquire the authority of a later A -> B -> A visit or runtime replacement.
export function useSecuritySettingsScope(clientId: string | null, generation: number) {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback(() => mounted.current
    && generation === workspaceGeneration()
    && clientId === useClientStore.getState().activeClientId,
  [clientId, generation]);
}
