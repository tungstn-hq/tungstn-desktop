// @vitest-environment happy-dom
import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { act, createElement, createRef } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import { LocalDraftRepository } from "../electron/local-draft-repository";
import { ThreadComposer } from "@/features/timeline/components/composer/thread-composer";
import { cleanupEventTileFixture, createEventTileFixture, textEvent } from "@/features/timeline/components/messages/event-tile-test-harness";
import { changeDraft, loadDraft, useDraftStore } from "@/features/timeline/state/draft-store";
import { checkSavedThreadSubmission, startBlankThreadDraft, submitThreadDraft } from "@/features/timeline/state/thread-draft-submission";

const mock = vi.hoisted(() => ({ repository: null, send: vi.fn(), check: vi.fn() }));
vi.mock("@/core/platform/local-drafts", () => ({ localDraftApi: () => mock.repository }));
vi.mock("@/core/bridge/rooms", async (original) => ({ ...await original(), sendThreadMessage: mock.send, checkThreadSubmission: mock.check }));
vi.mock("@/core/bridge/preferences", () => ({ getPreference: vi.fn(async () => null) }));

it.skipIf(process.platform === "win32").each(["Retry", "Send"])(
  "recovers with %s after the encrypted rename succeeds and directory fsync fails",
  async (action) => {
    const dir = mkdtempSync(path.join(tmpdir(), "tungstn-thread-fsync-"));
    const fixture = createEventTileFixture();
    onTestFinished(async () => {
      await cleanupEventTileFixture(fixture);
      mock.repository = null;
      rmSync(dir, { recursive: true, force: true });
    });
    let failNextSync = false;
    const repo = new LocalDraftRepository(dir, {
      encrypt: (text) => Buffer.from(text).map((byte) => byte ^ 0xaa),
      decrypt: (buffer) => buffer.map((byte) => byte ^ 0xaa).toString(),
    }, (fd) => {
      if (failNextSync) {
        failNextSync = false;
        const closed = openSync(dir, "r");
        closeSync(closed);
        fsyncSync(closed); // Real kernel error, after the encrypted rename has completed.
      }
      fsyncSync(fd);
    });
    mock.repository = repo;
    mock.send.mockReset().mockResolvedValue(undefined);
    useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
    const clientId = "alice", roomId = "!room:fixture", root = "$root";
    const target = { clientId, roomId, scope: { kind: "thread", root_event_id: root }, parentGeneration: 1 };
    const read = () => repo.read(clientId, roomId, root);
    const reply = { remote_event_id: "$selected", sender_id: "@peer:fixture", sender_name: "Peer" };
    repo.write(clientId, read().epoch, { version: 2, roomId, threadRootId: root, revision: 1, updatedAt: 1, text: "once", reply });
    const input = createRef();
    await act(async () => fixture.root.render(createElement(ThreadComposer, {
      target, generation: 2, inputRef: input, emojiEntries: [], original: textEvent({ id: root, body: "Original" }),
    })));
    const send = () => fixture.container.querySelector('button[aria-label="Send"]');
    expect(fixture.container.querySelector('[data-command-target="composer-input"]').textContent).toBe("once");
    expect(send().disabled).toBe(false);
    failNextSync = true;
    await act(async () => send().click());
    const landed = read().draft;
    expect(landed.submission).toMatchObject({ revision: 2 });
    expect(mock.send).not.toHaveBeenCalled();
    expect(fixture.container.querySelector('[data-command-target="composer-input"]').textContent).toBe("once");
    if (action === "Retry") {
      const retry = [...fixture.container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
      await act(async () => retry.click());
      const released = read().draft;
      expect(released.submission).toBeUndefined();
      expect(released.revision).toBeGreaterThan(landed.revision);
    }
    await act(async () => send().click());
    expect(mock.send).toHaveBeenCalledTimes(1);
    const sent = mock.send.mock.calls[0];
    expect(sent[2]).not.toBe(landed.submission.id);
    expect([sent[3], sent[5]]).toEqual(["once", "$selected"]);
    expect(read().draft).toMatchObject({ text: "", reply: null });
    expect(read().draft.submission).toBeUndefined();
  },
);

it.each(["accepted", "rejected"])("a late %s response to the original Send leaves a newer pending handoff intact", async (outcome) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tungstn-thread-late-ipc-"));
  onTestFinished(() => { mock.repository = null; rmSync(dir, { recursive: true, force: true }); });
  const repo = new LocalDraftRepository(dir, {
    encrypt: (text) => Buffer.from(text).map((byte) => byte ^ 0xaa),
    decrypt: (buffer) => buffer.map((byte) => byte ^ 0xaa).toString(),
  });
  mock.repository = repo;
  mock.check.mockReset().mockRejectedValue(new Error("status transport unavailable"));
  const clientId = "alice", roomId = "!room:fixture", root = "$original";
  const target = { clientId, roomId, scope: { kind: "thread", root_event_id: root }, parentGeneration: 1 };
  const read = () => repo.read(clientId, roomId, root);
  const resetEditor = () => useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
  function heldSend() {
    let accept, reject;
    const response = new Promise((ok, fail) => { accept = ok; reject = fail; });
    return { send: vi.fn(() => response), accept, reject };
  }
  resetEditor();
  await loadDraft(clientId, roomId, root);
  changeDraft(clientId, roomId, { text: "original" }, root);
  const old = heldSend();
  const first = submitThreadDraft(target, old.send);
  await vi.waitFor(() => expect(old.send).toHaveBeenCalledOnce());
  const originalId = read().draft.submission.id;

  resetEditor();
  await loadDraft(clientId, roomId, root);
  await checkSavedThreadSubmission(target);
  await startBlankThreadDraft(target, originalId);
  changeDraft(clientId, roomId, { text: "unrelated new message" }, root);
  const fresh = heldSend();
  const second = submitThreadDraft(target, fresh.send);
  await vi.waitFor(() => expect(fresh.send).toHaveBeenCalledOnce());
  const freshId = read().draft.submission.id;
  expect(freshId).not.toBe(originalId);
  if (outcome === "accepted") old.accept();
  else old.reject(new Error("old IPC completed after restart"));
  await first;
  expect(read().draft).toMatchObject({ text: "unrelated new message", submission: { id: freshId } });
  expect(read().archived).toHaveLength(1);
  expect(read().archived[0]).toMatchObject({ text: "original", submission: { id: originalId } });
  fresh.accept();
  await second;
  expect(read().draft.text).toBe("");
  expect(old.send).toHaveBeenCalledOnce();
  expect(fresh.send).toHaveBeenCalledOnce();
});
