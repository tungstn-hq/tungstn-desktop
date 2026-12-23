import { useClientStore } from "@/stores/client-store";
export { clearAccountThreadFiles } from "./state/thread-files";
export { clearMediaUploadConfigCache } from "./state/media-upload-config-cache";
export { flushAllDrafts, loadDraftIndex, removeAccountDrafts } from "./state/draft-store";

import { localDraftApi } from "@/core/platform/local-drafts";
import { flushAllDrafts, useDraftStore } from "./state/draft-store";

export function listenForDraftFlush(): () => void {
  try {
    return localDraftApi().onFlushRequested?.(async (mode) => {
      if (mode === "resume" || mode === "resume-core") {
        document.body.inert = false;
        if (mode === "resume-core") void useClientStore.getState().restoreSessions(true);
        return true;
      }
      if (mode === "freeze") document.body.inert = true;
      await flushAllDrafts();
      return !Object.values(useDraftStore.getState().entries).some((entry) => entry.dirty);
    }) ?? (() => undefined);
  } catch { return () => undefined; }
}
