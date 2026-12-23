import { checkThreadSubmission } from "@/core/bridge/rooms";
import type { LocalDraft } from "@/core/platform/local-drafts";
import { archiveThreadDraft, beginThreadSubmission, draftKey, finishThreadSubmission, flushDraft, restoreUnwrittenThreadDraft, useDraftStore } from "./draft-store";
import type { ThreadTarget } from "./thread-reader";

type Phase = "pending" | "unknown" | "failed" | "archiveFailed";
function setPhase(key: string, phase?: Phase) {
  useDraftStore.setState((state) => {
    const submissions = { ...state.submissions };
    if (phase) submissions[key] = phase;
    else delete submissions[key];
    return { submissions };
  });
}

async function resolve(target: ThreadTarget, id: string) {
  const { clientId, roomId, scope } = target;
  const key = draftKey(clientId, roomId, scope.root_event_id);
  const state = await checkThreadSubmission({ clientId, roomId, scope }, id).catch(() => "unknown" as const);
  if (useDraftStore.getState().entries[key]?.draft.submission?.id !== id) return;
  if (state === "unknown") { setPhase(key, "unknown"); return; }
  await finishThreadSubmission(clientId, roomId, scope.root_event_id, id, state === "accepted", () => {
    if (useDraftStore.getState().entries[key]) setPhase(key, state === "unsent" ? "failed" : undefined);
  });
}

/** A status check can fence a request that never arrived. It cannot enqueue. */
export async function checkSavedThreadSubmission(target: ThreadTarget) {
  const key = draftKey(target.clientId, target.roomId, target.scope.root_event_id);
  const { entries, submissions } = useDraftStore.getState();
  const id = entries[key]?.draft.submission?.id;
  if (!id || submissions[key] === "pending") return;
  setPhase(key, "pending");
  await resolve(target, id);
}

export async function startBlankThreadDraft({ clientId, roomId, scope }: ThreadTarget, id: string) {
  const key = draftKey(clientId, roomId, scope.root_event_id);
  const phase = useDraftStore.getState().submissions[key];
  if (phase !== "unknown" && phase !== "archiveFailed") return;
  setPhase(key, "pending");
  try {
    if (await archiveThreadDraft(clientId, roomId, scope.root_event_id, id)) setPhase(key);
  } catch {
    if (useDraftStore.getState().entries[key]?.draft.submission?.id === id) setPhase(key, "archiveFailed");
  }
}

export async function submitThreadDraft(target: ThreadTarget, send: (draft: LocalDraft, id: string) => Promise<void>, gifUrl?: string) {
  const { clientId, roomId, scope } = target;
  const root = scope.root_event_id;
  const key = draftKey(clientId, roomId, root);
  if (useDraftStore.getState().submissions[key] === "pending") return;
  const original = useDraftStore.getState().entries[key];
  let phaseSet = false;
  if (original?.resolvedSubmissionId) {
    setPhase(key, "pending");
    phaseSet = true;
    await flushDraft(clientId, roomId, root);
    const latest = useDraftStore.getState().entries[key];
    if (!latest || latest.epoch !== original.epoch) return;
    if (latest.error) { setPhase(key, "failed"); return; }
    if (latest.editRevision !== original.editRevision) { setPhase(key); return; }
    if (latest.dirty || latest.resolvedSubmissionId) { setPhase(key, "failed"); return; }
  }
  const id = crypto.randomUUID();
  const draft = beginThreadSubmission(clientId, roomId, root, id, gifUrl);
  if (!draft) {
    if (phaseSet) setPhase(key);
    return;
  }
  if (!phaseSet) setPhase(key, "pending");
  await flushDraft(clientId, roomId, root);
  const entry = useDraftStore.getState().entries[key];
  if (entry?.draft.submission?.id !== id) return;
  if (entry.dirty || entry.error) {
    // No request was issued. Keep the text when secure storage is unavailable.
    restoreUnwrittenThreadDraft(clientId, roomId, root, id);
    setPhase(key, "failed");
    return;
  }
  try {
    await send(draft, id);
  } catch {
    await resolve(target, id);
    return;
  }
  if (useDraftStore.getState().entries[key]?.draft.submission?.id !== id) return;
  await finishThreadSubmission(clientId, roomId, root, id, true, () => {
    if (useDraftStore.getState().entries[key]) setPhase(key);
  });
}
