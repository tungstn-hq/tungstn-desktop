import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalDraftRepository } from "./local-draft-repository";
import type { LocalDraft } from "./local-draft-types";

const directories: string[] = [];
function repository() {
  const root = mkdtempSync(path.join(tmpdir(), "tungstn-draft-test-"));
  directories.push(root);
  const cipher = {
    encrypt: (text: string) => Buffer.from(Buffer.from(text).map((byte) => byte ^ 0xab)),
    decrypt: (bytes: Buffer) => Buffer.from(Buffer.from(bytes).map((byte) => byte ^ 0xab)).toString(),
  };
  return { root, cipher, repo: new LocalDraftRepository(root, cipher) };
}
const draft = (revision = 1): LocalDraft => ({ version: 1, roomId: "!same:example.org", revision, updatedAt: 123, text: "Unsent **text** @alice:example.org", reply: { remote_event_id: "$reply", sender_id: "@alice:example.org", sender_name: "Alice" } });
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));

describe("local draft durability", () => {
  it("only acknowledges the handoff that owns the saved thread revision", () => {
    const { repo } = repository();
    const thread = { ...draft(2), version: 2 as const, threadRootId: "$root" };
    const epoch = repo.read("me", thread.roomId, thread.threadRootId).epoch;
    const handoff = { ...thread, revision: 3, submission: { id: "00000000-0000-4000-a000-000000000001", revision: 3 } };
    repo.write("me", epoch, thread);
    expect(() => repo.write("me", epoch, { ...handoff, revision: 2, submission: { ...handoff.submission, revision: 2 } })).toThrow("changed");
    repo.write("me", epoch, handoff);
    repo.write("me", epoch, handoff);
    const other = { id: "00000000-0000-4000-a000-000000000002", revision: 4 };
    expect(() => repo.write("me", epoch, { ...handoff, revision: 4, submission: other })).toThrow("changed");
    expect(repo.read("me", thread.roomId, thread.threadRootId).draft).toEqual(handoff);
  });

  it("recovers an independently submitted GIF and the text still being composed after restart", () => {
    const { root, repo, cipher } = repository();
    const held = { ...draft(3), version: 2 as const, threadRootId: "$gif", cursorPosition: 4, submission: {
      id: "00000000-0000-4000-a000-000000000001", revision: 3, gifUrl: "https://example.org/picked.gif",
    } };
    const epoch = repo.read("me", held.roomId, held.threadRootId).epoch;
    repo.write("me", epoch, held);
    expect(() => repo.write("me", epoch, { ...held, submission: { ...held.submission, gifUrl: "changed" } })).toThrow("changed");
    const archived = repo.archiveThread("me", epoch, held.roomId, held.threadRootId, held.submission);
    expect(archived.archived).toEqual([held]);
    expect(archived.draft).toMatchObject({ text: held.text, cursorPosition: 4, revision: 4, reply: null });
    expect(new LocalDraftRepository(root, cipher).read("me", held.roomId, held.threadRootId).draft).toEqual(archived.draft);
  });

  it("atomically archives repeated unconfirmed revisions, rejects stale writers and restores a blank thread after restart", () => {
    const { root, repo, cipher } = repository();
    const a = { ...draft(3), version: 2 as const, threadRootId: "$a",
      submission: { id: "10000000-0000-4000-a000-000000000001", revision: 3 } };
    const epoch = repo.read("me", a.roomId, "$a").epoch;
    repo.write("me", epoch, a);
    const archive = (revision: number) => repo.archiveThread("me", epoch, a.roomId, "$a", { ...a.submission, revision });
    expect(() => archive(2)).toThrow("changed");
    expect(() => repo.recover("me", a.roomId, "$a")).toThrow("Check");
    const blank = { version: 2 as const, roomId: a.roomId, threadRootId: "$a", revision: 4, updatedAt: 1, text: "", reply: null };
    expect(() => repo.write("me", epoch, blank)).toThrow("delivery check");
    const locked = new LocalDraftRepository(root, { ...cipher, decrypt: () => { throw new Error("key unavailable"); } });
    const lockedEpoch = locked.read("me", a.roomId).epoch;
    expect(() => locked.archiveThread("me", lockedEpoch, a.roomId, "$a", a.submission)).toThrow("key unavailable");
    expect(repo.read("me", a.roomId, "$a").draft).toEqual(a);

    const first = archive(3);
    expect(first.archived).toEqual([a]);
    expect(first.draft).toMatchObject({ text: "", reply: null, revision: 4 });
    expect(first.draft?.submission).toBeUndefined();
    expect(archive(3)).toEqual(first);
    const reopened = new LocalDraftRepository(root, cipher);
    const stored = reopened.read("me", a.roomId, "$a");
    expect(stored.draft).toEqual(first.draft);
    expect(stored.archived).toEqual([a]);
    expect(() => reopened.write("me", stored.epoch, a)).toThrow("archived");
    expect(() => reopened.write("me", stored.epoch, blank, a.submission.id)).toThrow("archived");

    const second = { ...a, revision: 6, text: "second", reply: null,
      submission: { id: "10000000-0000-4000-a000-000000000002", revision: 6 } };
    reopened.write("me", stored.epoch, second);
    expect(() => reopened.archiveThread("me", stored.epoch, a.roomId, "$a", a.submission)).toThrow("changed");
    const two = reopened.archiveThread("me", stored.epoch, a.roomId, "$a", second.submission);
    expect(two.archived).toEqual([a, second]);
    const fresh = { ...blank, revision: 8, text: "fresh unrelated draft", reply: a.reply };
    reopened.write("me", stored.epoch, fresh);
    expect(reopened.read("me", a.roomId, "$a").archived).toEqual([a, second]);
    const directory = path.join(root, readdirSync(root)[0]!);
    const damaged = path.join(directory, readdirSync(directory).find((name) => name.endsWith(a.submission.id + ".held"))!);
    writeFileSync(damaged, "damaged ciphertext");
    expect(reopened.read("me", a.roomId, "$a")).toMatchObject({ draft: fresh, archived: [second], unreadableArchivedIds: [a.submission.id] });
    reopened.recover("me", a.roomId, "$a");
    expect(reopened.read("me", a.roomId, "$a").draft).toEqual(fresh);
    expect(() => reopened.write("me", stored.epoch, a)).toThrow("archived");
    reopened.write("me", stored.epoch, { ...fresh, revision: 9, text: "later edit" });
    expect(reopened.read("me", a.roomId, "$a").draft).toMatchObject({ text: "later edit", reply: a.reply });
    expect(readFileSync(damaged, "utf8")).toBe("damaged ciphertext");
    expect(reopened.read("me", a.roomId, "$b").archived).toBeUndefined();
    expect(reopened.read("another", a.roomId, "$a").archived).toBeUndefined();
    reopened.clearAccount("me");
    expect(reopened.read("me", a.roomId, "$a").draft).toBeNull();
    expect(reopened.read("me", a.roomId, "$a").archived).toBeUndefined();
    expect(() => reopened.archiveThread("me", stored.epoch, a.roomId, "$a", second.submission)).toThrow("expired");
  });

  it("restores a legacy room draft and independent thread texts and reply targets after restart (T3)", () => {
    const { root, cipher, repo } = repository();
    const room = draft(40);
    const a = { ...draft(), version: 2 as const, threadRootId: "$a", text: "thread A", cursorPosition: 0 };
    const b = { ...a, threadRootId: "$b", text: "thread B", cursorPosition: 5, reply: { ...a.reply!, remote_event_id: "$b-reply" } };
    const epoch = repo.read("me", room.roomId).epoch;
    repo.write("me", epoch, room);
    repo.write("me", epoch, a);
    repo.write("me", epoch, b);
    const peerEpoch = repo.read("other", room.roomId, "$a").epoch;
    repo.write("other", peerEpoch, { ...a, text: "other account" });
    const reopened = new LocalDraftRepository(root, cipher);
    expect(reopened.read("me", room.roomId).draft).toEqual(room);
    expect(reopened.read("me", room.roomId, "$a").draft).toEqual(a);
    expect(reopened.read("me", room.roomId, "$b").draft).toEqual(b);
    expect(reopened.read("other", room.roomId, "$a").draft?.text).toBe("other account");
    const newEpoch = reopened.read("me", room.roomId, "$a").epoch;
    reopened.write("me", newEpoch, { ...a, revision: 2, text: "", reply: null });
    reopened.write("me", newEpoch, a);
    expect(reopened.read("me", room.roomId, "$a").draft?.text).toBe("");
    expect(reopened.read("me", room.roomId, "$b").draft).toEqual(b);
    expect(reopened.read("me", room.roomId).draft).toEqual(room);
    reopened.clearAccount("me");
    expect(reopened.read("me", room.roomId, "$b").draft).toBeNull();
    expect(() => reopened.write("me", newEpoch, b)).toThrow("expired");
    expect(reopened.read("other", room.roomId, "$a").draft?.text).toBe("other account");
  });

  it("survives a new repository instance, encrypts bytes, isolates equal room IDs and rejects stale revisions", () => {
    const { repo, root, cipher } = repository();
    const current = { ...draft(2), cursorPosition: 6 };
    repo.write("a", repo.read("a", current.roomId).epoch, current);
    repo.write("a", repo.read("a", draft().roomId).epoch, { ...draft(1), text: "stale" });
    repo.write("b", repo.read("b", draft().roomId).epoch, { ...draft(), text: "Other account" });
    const restored = new LocalDraftRepository(root, cipher);
    expect(restored.read("a", current.roomId).draft).toEqual(current);
    expect(restored.read("b", draft().roomId).draft?.text).toBe("Other account");
    const directory = path.join(root, readdirSync(root)[0]!);
    expect(readFileSync(path.join(directory, readdirSync(directory)[0]!)).toString()).not.toContain("Unsent");
  });

  it.each([-1, 1.5, draft().text.length + 1])("rejects an invalid saved cursor offset %s", (cursorPosition) => {
    const { repo } = repository();
    const room = draft();
    const epoch = repo.read("a", room.roomId).epoch;
    repo.write("a", epoch, room);
    expect(() => repo.write("a", epoch, { ...draft(2), cursorPosition })).toThrow("Invalid draft");
    expect(repo.read("a", room.roomId).draft).toEqual(room);
  });

  it("rejects a late write after explicit account cleanup without affecting another account", () => {
    const { repo } = repository();
    const epoch = repo.read("a", draft().roomId).epoch;
    repo.write("a", epoch, draft());
    repo.write("b", repo.read("b", draft().roomId).epoch, draft());
    repo.clearAccount("a");
    expect(() => repo.write("a", epoch, draft(2))).toThrow("expired");
    expect(repo.list("a")).toEqual([]);
    expect(repo.list("b")).toEqual([draft().roomId]);
  });

  it("does not overwrite corrupt records or a committed record after interrupted staging", () => {
    const { repo, root } = repository();
    const epoch = repo.read("a", draft().roomId).epoch;
    repo.write("a", epoch, draft());
    const directory = path.join(root, readdirSync(root)[0]!);
    const file = path.join(directory, readdirSync(directory)[0]!);
    writeFileSync(`${file}.tmp`, "incomplete");
    expect(repo.read("a", draft().roomId).draft).toEqual(draft());
    writeFileSync(file, "corrupt");
    expect(() => repo.write("a", epoch, draft(2))).toThrow();
    expect(readFileSync(file).toString()).toBe("corrupt");
    repo.write("a", epoch, { ...draft(), roomId: "!valid", text: "Valid neighbor" });
    expect(repo.list("a")).toEqual(["!valid"]);
    repo.recover("a", draft().roomId);
    repo.write("a", epoch, { ...draft(2), text: "Recovered" });
    expect(repo.read("a", draft().roomId).draft?.text).toBe("Recovered");
    const recovery = readdirSync(directory).find((name) => name.includes(".recovery-"));
    expect(recovery).toBeDefined();
    expect(readFileSync(path.join(directory, recovery!)).toString()).toBe("corrupt");
  });
});
