import { useEffect, useState } from "react";
import { fetchPlayableMediaBytes } from "./media-download-service";
import { decodeTextFilePreview, TEXT_FILE_DOWNLOAD_LIMIT, type TextFilePreview } from "./text-file-preview";
import type { MediaDownloadController } from "./use-media-download";

const previews = new Map<string, TextFilePreview>();
const pendingPreviews = new Map<string, Promise<TextFilePreview | null>>();
const PREVIEW_CACHE_LIMIT = 32;

export function useTextFilePreview({
  clientId,
    enabled,
    download,
    size,
    sourceJson,
    url,
}: {
  clientId?: string | null;
    enabled: boolean;
    download: MediaDownloadController;
    size: number | null;
    sourceJson?: string | null;
    url: string;
}): TextFilePreview | null {
    const localUrl = download.downloadStatus.localUrl;
    const localMediaKey = download.mediaKey;
    const canPreview = enabled && download.statusReady && !download.unavailable
        && (size === null || size <= TEXT_FILE_DOWNLOAD_LIMIT);
    const key = canPreview && clientId ? JSON.stringify([clientId, sourceJson || url]) : null;
    const [state, setState] = useState<{ key: string; preview: TextFilePreview | null } | null>(null);

    useEffect(() => {
        if (!key) return;
        let cancelled = false;
        const cached = previews.get(key);
        if (cached) {
            setState({ key, preview: cached });
            return;
        }
        let pending = pendingPreviews.get(key);
        if (!pending) {
            pending = fetchPlayableMediaBytes({ clientId, localMediaKey, localUrl, sourceJson, url })
                .then(({ bytes }) => decodeTextFilePreview(bytes))
                .catch(() => null)
                .then((preview) => {
                    pendingPreviews.delete(key);
                    if (preview) {
                        previews.set(key, preview);
                        if (previews.size > PREVIEW_CACHE_LIMIT) {
                            const oldest = previews.keys().next().value;
                            if (oldest) previews.delete(oldest);
                        }
                    }
                    return preview;
                });
            pendingPreviews.set(key, pending);
        }
        void pending.then((preview) => {
            if (!cancelled) setState({ key, preview });
        });
        return () => { cancelled = true; };
    }, [clientId, key, localMediaKey, localUrl, sourceJson, url]);

    return key && state?.key === key ? state.preview : null;
}
