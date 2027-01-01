import { useEffect, useState } from "react";
import {
  fetchMediaBytes,
  mediaBlobType,
} from "./media-download-service";

export function useEncryptedMediaObjectUrl(
  clientId: string | null | undefined,
  sourceJson: string | null | undefined,
  mimeType?: string | null,
) {
  const [state, setState] = useState<{
    clientId?: string | null;
    sourceJson?: string | null;
    url: string | null;
    blob: Blob | null;
    loading: boolean;
    error: boolean;
  }>({ url: null, blob: null, loading: false, error: false });

  useEffect(() => {
    if (!sourceJson || !clientId) {
      setState({ clientId, sourceJson, url: null, blob: null, loading: false, error: false });
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    setState({ clientId, sourceJson, url: null, blob: null, loading: true, error: false });

    void fetchMediaBytes({ clientId, sourceJson, url: "" })
      .then((response) => {
        if (cancelled) return;
        const blob = new Blob([response.bytes], {
          type: mediaBlobType(mimeType, response.mimeType),
        });
        objectUrl = URL.createObjectURL(blob);
        setState({ clientId, sourceJson, url: objectUrl, blob, loading: false, error: false });
      })
      .catch(() => {
        if (!cancelled) setState({ clientId, sourceJson, url: null, blob: null, loading: false, error: true });
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [clientId, mimeType, sourceJson]);

  return state.clientId === clientId && state.sourceJson === sourceJson
    ? state
    : { url: null, blob: null, loading: Boolean(clientId && sourceJson), error: false };
}
