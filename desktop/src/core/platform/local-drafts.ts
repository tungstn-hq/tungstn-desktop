import { getElectronApi } from "./electron-api";
import type { LocalDraftApi } from "../../../electron/local-draft-types";

export type { ArchivedThreadDraft, DraftReply, LocalDraft } from "../../../electron/local-draft-types";

export function localDraftApi(): LocalDraftApi {
  const api = getElectronApi()?.localDrafts;
  if (!api) throw new Error("Secure draft storage is unavailable");
  return api;
}
