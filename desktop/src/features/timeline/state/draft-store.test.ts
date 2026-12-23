import { beforeEach, describe, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), list: vi.fn(), clearAccount: vi.fn() }));
vi.mock("@/core/platform/local-drafts", () => ({ localDraftApi: () => api }));
import { changeDraft, clearSubmittedDraft, draftKey, flushDraft, loadDraft, removeAccountDrafts, selectThreadDraftReply, useDraftStore } from "./draft-store";

const saved = { version: 1, roomId: "!room", text: "Previously saved **work** @alice:example.org", cursorPosition: 9, reply: null, revision: 200, updatedAt: 1 };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
beforeEach(() => {
  useDraftStore.setState({ entries: {}, roomIds: {} });
  api.read.mockReset().mockResolvedValue({ epoch: "epoch", draft: null });
  api.write.mockReset().mockResolvedValue(undefined);
  api.clearAccount.mockReset().mockResolvedValue(undefined);
});

describe("durable composer drafts", () => {
  it("ignores a thread reply selection that finishes loading after account cleanup", async () => {
    const read = deferred<{ epoch: string; draft: null }>();
    api.read.mockReturnValueOnce(read.promise);
    const selected = selectThreadDraftReply("a", "!room", "$root", {
      remote_event_id: "$reply", sender_id: "@peer:fixture", sender_name: "Peer",
    });
    await removeAccountDrafts("a");
    read.resolve({ epoch: "closed", draft: null });
    await selected;
    await flushDraft("a", "!room", "$root");
    expect(useDraftStore.getState().entries[draftKey("a", "!room", "$root")]).toBeUndefined();
    expect(api.write).not.toHaveBeenCalled();
  });

  it("merges a reply chosen during delayed hydration with the saved text and caret", async () => {
    const read = deferred<{ epoch: string; draft: typeof saved }>();
    api.read.mockReturnValue(read.promise);
    const loading = loadDraft("a", "!room");
    changeDraft("a", "!room", { reply: { remote_event_id: "$reply", sender_id: "@alice:example.org", sender_name: "Alice" } });
    read.resolve({ epoch: "epoch", draft: saved });
    await loading;
    await flushDraft("a", "!room");
    expect(api.write.mock.calls[0]?.[2]).toMatchObject({ text: saved.text, cursorPosition: 9, reply: { remote_event_id: "$reply" }, revision: 201 });
  });

  it("keeps newer typing through delayed hydration and send completion, and clears only the accepted edit", async () => {
    const read = deferred<{ epoch: string; draft: typeof saved }>();
    api.read.mockReturnValue(read.promise);
    const loading = loadDraft("a", "!room");
    changeDraft("a", "!room", { text: "submitted" });
    const submitted = useDraftStore.getState().entries[draftKey("a", "!room")]!.editRevision;
    changeDraft("a", "!room", { text: "newer", cursorPosition: 2 });
    read.resolve({ epoch: "epoch", draft: saved });
    await loading;
    expect(clearSubmittedDraft("a", "!room", submitted)).toBe(false);
    await flushDraft("a", "!room");
    expect(api.write.mock.calls.at(-1)?.[2]).toMatchObject({ text: "newer", cursorPosition: 2 });
    const current = useDraftStore.getState().entries[draftKey("a", "!room")]!.editRevision;
    expect(clearSubmittedDraft("a", "!room", current)).toBe(true);
    await flushDraft("a", "!room");
    expect(api.write.mock.calls.at(-1)?.[2]).toMatchObject({ text: "", cursorPosition: 0, reply: null });
  });

  it("persists a caret move once and still clears the submitted text on acceptance", async () => {
    api.read.mockResolvedValueOnce({ epoch: "epoch", draft: saved });
    await loadDraft("a", "!room");
    const entry = () => useDraftStore.getState().entries[draftKey("a", "!room")]!;
    const submitted = entry().editRevision;
    changeDraft("a", "!room", { text: saved.text, cursorPosition: 0 });
    await flushDraft("a", "!room");
    expect(api.write.mock.calls[0]?.[2]).toMatchObject({ text: saved.text, cursorPosition: 0, revision: saved.revision + 1 });
    changeDraft("a", "!room", { text: saved.text, cursorPosition: 0 });
    await flushDraft("a", "!room");
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(clearSubmittedDraft("a", "!room", submitted)).toBe(true);
    await flushDraft("a", "!room");
    expect(entry().draft).toMatchObject({ text: "", cursorPosition: 0 });
  });

  it("retains unsaved text after a denied write and retries without cross-account changes", async () => {
    await loadDraft("a", "!room");
    await loadDraft("b", "!room");
    changeDraft("a", "!room", { text: "A" });
    changeDraft("b", "!room", { text: "B" });
    api.write.mockRejectedValueOnce(new Error("disk full"));
    await flushDraft("a", "!room");
    expect(useDraftStore.getState().entries[draftKey("a", "!room")]).toMatchObject({ error: true, dirty: true, draft: { text: "A" } });
    await flushDraft("a", "!room");
    expect(useDraftStore.getState().entries[draftKey("a", "!room")]?.dirty).toBe(false);
    await removeAccountDrafts("a");
    expect(useDraftStore.getState().entries[draftKey("b", "!room")]?.draft.text).toBe("B");
    await flushDraft("b", "!room");
  });

  it("excludes ephemeral non-/me slash commands from roomIds and skips disk persistence while preserving /me and replies", async () => {
    await loadDraft("a", "!room");

    // Ephemeral slash commands must not stamp a Draft badge or write to disk
    for (const commandText of ["/join #general:matrix.org", "/leave", "/gif cats", "/me", "/me   "]) {
      changeDraft("a", "!room", { text: commandText });
      expect(useDraftStore.getState().roomIds.a ?? []).not.toContain("!room");
      await flushDraft("a", "!room");
      expect(api.write).not.toHaveBeenCalled();
    }

    // /me with non-empty action text IS a real draft
    changeDraft("a", "!room", { text: "/me waves happily" });
    expect(useDraftStore.getState().roomIds.a).toContain("!room");
    await flushDraft("a", "!room");
    expect(api.write).toHaveBeenCalledTimes(1);
    expect(api.write.mock.calls[0]?.[2]).toMatchObject({ text: "/me waves happily" });

    // A slash command with an active reply keeps the reply draft visible and persisted
    api.write.mockClear();
    changeDraft("a", "!room", {
      text: "/join #other:matrix.org",
      reply: { remote_event_id: "$r1", sender_id: "@alice:matrix.org", sender_name: "Alice" },
    });
    expect(useDraftStore.getState().roomIds.a).toContain("!room");
    await flushDraft("a", "!room");
    expect(api.write).toHaveBeenCalledTimes(1);
  });

  it("preserves an in-progress ephemeral /join draft during delayed loadDraft without flushing it to disk", async () => {
    const read = deferred<{ epoch: string; draft: null }>();
    api.read.mockReturnValueOnce(read.promise);
    const loading = loadDraft("a", "!room");

    changeDraft("a", "!room", { text: "/join #rust:matrix.org", cursorPosition: 22 });
    read.resolve({ epoch: "epoch", draft: null });
    await loading;

    expect(useDraftStore.getState().entries[draftKey("a", "!room")]?.draft.text).toBe("/join #rust:matrix.org");
    expect(useDraftStore.getState().roomIds.a ?? []).not.toContain("!room");
    await flushDraft("a", "!room");
    expect(api.write).not.toHaveBeenCalled();
  });
});
