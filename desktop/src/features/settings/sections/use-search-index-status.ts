import { useCallback, useEffect, useRef, useState } from "react";
import { getSearchIndexStatus } from "@/core/bridge/rooms";
import type { SearchIndexStatus } from "@/core/types";

type RefreshOptions = { silent?: boolean };
type Refresh = (options?: RefreshOptions) => Promise<void>;

export function useSearchIndexStatus(clientId: string, enabled: boolean) {
  const [status, setStatus] = useState<SearchIndexStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reader = useRef<Refresh>(async () => {});
  const refresh = useCallback<Refresh>((options) => reader.current(options), []);

  useEffect(() => {
    setStatus(null);
    setError(null);
    setLoading(false);
    if (!enabled || !clientId) return;
    let disposed = false;
    let latestRequest = 0;
    const load: Refresh = async (options) => {
      const request = ++latestRequest;
      if (!options?.silent) setLoading(true);
      try {
        const next = await getSearchIndexStatus(clientId);
        if (!disposed && request === latestRequest) {
          setStatus(next);
          setError(null);
        }
      } catch (cause) {
        if (!disposed && request === latestRequest) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        if (!disposed && request === latestRequest) setLoading(false);
      }
    };
    reader.current = load;
    void load();
    // This reads local status. Decryption and live sync can add searchable
    // messages after a history job has finished, including while the crawler is stopped.
    const interval = window.setInterval(() => { void load({ silent: true }); }, 5000);
    return () => {
      disposed = true;
      window.clearInterval(interval);
      reader.current = async () => {};
    };
  }, [clientId, enabled]);

  return { status, loading, error, setError, refresh };
}
