// @vitest-environment happy-dom
import { act, createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ArchivedThreadDraft, LocalDraft } from "@/core/platform/local-drafts";
import { writeClipboardText } from "@/lib/clipboard";
import { launchRoom } from "@/test/launch-fixtures";
import { useRoomStore } from "@/stores/room-store";
import { ContextActionHost } from "@/features/context-actions";
import { useThreadFiles } from "../../state/thread-files";
import * as bridge from "@/core/bridge/rooms";
import { changeDraft, draftKey, flushAllDrafts, recoverDraft, useDraftStore } from "../../state/draft-store";
import { type ThreadTarget } from "../../state/thread-reader";
import { cleanupEventTileFixture, createEventTileFixture, textEvent, type EventTileFixture } from "../messages/event-tile-test-harness";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { ThreadComposer } from "./thread-composer";

const storage = vi.hoisted(() => new Map<string, LocalDraft>());
const archives = vi.hoisted(() => new Map<string, ArchivedThreadDraft[]>());
const beforeArchive = vi.hoisted(() => vi.fn());
const beforeWrite = vi.hoisted(() => vi.fn<(_draft: LocalDraft) => void>());
vi.mock("@/core/platform/local-drafts", () => ({ localDraftApi: () => ({
  read: async (clientId: string, roomId: string, root?: string) => ({
    epoch: "fixture", draft: storage.get(JSON.stringify([clientId, roomId, root])) ?? null,
    archived: archives.get(JSON.stringify([clientId, roomId, root])),
  }),
  write: async (clientId: string, _: string, draft: LocalDraft) => {
    beforeWrite(draft);
    storage.set(JSON.stringify([clientId, draft.roomId, draft.threadRootId]), draft);
  },
  archiveThread: async (clientId: string, _: string, roomId: string, root: string, submission: { id: string; revision: number }) => {
    beforeArchive();
    const key = JSON.stringify([clientId, roomId, root]);
    const saved = storage.get(key);
    if (saved?.version !== 2 || saved.submission?.id !== submission.id || saved.revision !== submission.revision) throw new Error("conflict");
    const archived = [...(archives.get(key) ?? []), { ...saved, submission: saved.submission }];
    const draft = { ...saved, submission: undefined, text: "", reply: null, revision: saved.revision + 1 };
    storage.set(key, draft);
    archives.set(key, archived);
    return { epoch: "fixture", draft, archived };
  },
  recover: async (clientId: string, roomId: string, root?: string) => {
    storage.delete(JSON.stringify([clientId, roomId, root]));
  },
}) }));
vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof bridge>(),
  banRoomUser: vi.fn(),
  checkThreadSubmission: vi.fn(),
  kickRoomUser: vi.fn(),
  sendMessage: vi.fn(),
  sendThreadFile: vi.fn(),
  sendThreadMessage: vi.fn(),
}));
vi.mock("@/core/bridge/preferences", () => ({ getPreference: vi.fn(async () => null) }));
vi.mock("@/lib/clipboard", () => ({ writeClipboardText: vi.fn(async () => {}) }));
vi.mock("./gif-picker", () => ({
  GifPicker: ({ onSelect }: { onSelect: (gif: { fullResUrl: string }) => void }) =>
    <button onClick={() => onSelect({ fullResUrl: "https://example.org/selected.gif" })}>Choose a GIF</button>,
  CompactGifPicker: ({ onSelect }: { onSelect: (gif: { fullResUrl: string }) => void }) =>
    <button onClick={() => onSelect({ fullResUrl: "https://example.org/compact.gif" })}>Choose a matching GIF</button>,
}));

let fixture: EventTileFixture;
const input = createRef<ComposerEditorHandle>();
const editor = () => fixture.container.querySelector<HTMLElement>('[data-command-target="composer-input"]')!;
function target(clientId: string, root: string): ThreadTarget {
  return { clientId, roomId: "!test:fixture", scope: { kind: "thread", root_event_id: root }, parentGeneration: 1 };
}
const a = target("alice", "$a");
const b = target("alice", "$b");
const other = target("bob", "$a");
async function open(view: ThreadTarget, available = true) {
  const root = view.scope.root_event_id;
  await act(async () => {
    fixture.root.render(<ThreadComposer key={JSON.stringify(view)} target={view} generation={2} inputRef={input}
      emojiEntries={[]} original={available ? textEvent({ id: root, body: "Root " + root }) : undefined} />);
  });
}
async function type(value: string) {
  await act(async () => {
    editor().textContent = value;
    editor().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const send = () => fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
const button = (name: string) => [...fixture.container.querySelectorAll("button")].find((b) => b.textContent === name);
const recordKey = JSON.stringify([a.clientId, a.roomId, a.scope.root_event_id]);
const text = (v: ThreadTarget) => useDraftStore.getState().entries[draftKey(v.clientId, v.roomId, v.scope.root_event_id)]?.draft.text;

beforeEach(() => {
  fixture = createEventTileFixture();
  storage.clear();
  archives.clear();
  beforeArchive.mockReset();
  beforeWrite.mockReset();
  useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
  vi.mocked(bridge.banRoomUser).mockReset().mockResolvedValue(undefined);
  vi.mocked(bridge.checkThreadSubmission).mockReset().mockResolvedValue("unsent");
  vi.mocked(bridge.kickRoomUser).mockReset().mockResolvedValue(undefined);
  vi.mocked(bridge.sendThreadMessage).mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
  await cleanupEventTileFixture(fixture);
  await flushAllDrafts();
});

it("opens the parent room leave confirmation from a thread and keeps its file queued", async () => {
  const room = launchRoom({ client_id: a.clientId, room_id: a.roomId, display_name: "Parent room" });
  useRoomStore.setState({ rooms: [{ ...room, client_id: "bob" }, room] });
  await act(async () => fixture.root.render(<><ContextActionHost /><ThreadComposer target={a} generation={2} inputRef={input}
    emojiEntries={[]} original={textEvent({ id: a.scope.root_event_id })} /></>));
  const fileInput = fixture.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(fileInput, "files", { value: [new File(["draft"], "queued.txt", { type: "text/plain" })] });
  await act(async () => fileInput.dispatchEvent(new Event("change", { bubbles: true })));
  await type("/leave");
  await act(async () => send().click());
  const dialog = document.body.querySelector('[role="alertdialog"]');
  expect(dialog?.textContent).toContain("Leave Parent room?");
  await act(async () => Array.from(dialog!.querySelectorAll("button")).find(b => b.textContent === "Cancel")!.click());
  await vi.waitFor(() => expect(document.activeElement).toBe(editor()));
  expect(fixture.container.textContent).toContain("queued.txt");
  expect(bridge.sendThreadFile).not.toHaveBeenCalled();
  expect(bridge.sendThreadMessage).not.toHaveBeenCalled();
  expect(bridge.sendMessage).not.toHaveBeenCalled();
  useThreadFiles.setState({ files: {} });
});

it("accepts /leave with Enter while the thread history is still loading", async () => {
  const room = launchRoom({ client_id: a.clientId, room_id: a.roomId, display_name: "Parent room" });
  useRoomStore.setState({ rooms: [room] });
  await act(async () => fixture.root.render(<><ContextActionHost />
    <ThreadComposer target={a} inputRef={input} emojiEntries={[]} /></>));
  await type("/leave");
  const command = fixture.container.querySelector<HTMLInputElement>('input[data-composer-slash-command-name="leave"]')!;
  await act(async () => command.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const dialog = document.body.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent).toContain("Leave Parent room?");
  await act(async () => Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "Cancel")!.click());
  await vi.waitFor(() => expect(document.activeElement).toBe(editor()));
  expect(bridge.sendThreadMessage).not.toHaveBeenCalled();
});

it("retains the thread draft when posting rights change and hides the editor in an upgraded room", async () => {
  const view = (access: "writable" | "restricted" | "upgraded") => fixture.root.render(
    <ThreadComposer target={a} access={access} original={textEvent({ id: "$a" })} generation={2} inputRef={input} emojiEntries={[]} />,
  );
  await act(async () => view("writable"));
  await type("Draft for this thread");
  for (const access of ["restricted", "upgraded"] as const) {
    await act(async () => view(access));
    expect(editor()).toBeNull();
    expect(send()).toBeNull();
    expect(fixture.container.querySelector('input[type="file"]')).toBeNull();
  }
  await act(async () => view("writable"));
  expect(editor().textContent).toBe("Draft for this thread");
  expect(bridge.sendThreadMessage).not.toHaveBeenCalled();
});

it("renders the replacement room knock and cancel actions in an upgraded thread composer", async () => {
  const onAction = vi.fn();
  await act(async () => fixture.root.render(
    <ThreadComposer
      target={a}
      access="upgraded"
      replacementAction={{ kind: "knock", onAction }}
      original={textEvent({ id: "$a" })}
      generation={2}
      inputRef={input}
      emojiEntries={[]}
    />,
  ));
  const button = fixture.container.querySelector("button")!;
  expect(button.textContent).toBe("Request access");
  await act(async () => button.click());
  expect(onAction).toHaveBeenCalledOnce();
});

it("retains each destination during a pending send and restores its reply target through renderer restart (T3)", async () => {
  const reply = { remote_event_id: "$a1", sender_id: "@peer:fixture", sender_name: "Peer" };
  changeDraft(a.clientId, a.roomId, { text: "room draft" });
  changeDraft(a.clientId, a.roomId, { reply }, "$a");
  await open(a);
  expect(fixture.container.textContent).not.toContain("Thread ·");
  expect(fixture.container.textContent).toContain("Replying to Peer");
  await type("to A");
  expect(send().disabled).toBe(false);
  let accept!: () => void;
  vi.mocked(bridge.sendThreadMessage).mockReturnValueOnce(new Promise((resolve) => { accept = resolve; }));
  await act(async () => { send().focus(); send().click(); editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(1);
  expect(bridge.sendThreadMessage).toHaveBeenCalledWith({ clientId: a.clientId, roomId: a.roomId, scope: a.scope }, 2,
    expect.any(String), "to A", null, "$a1", []);
  expect(document.activeElement).toBe(editor());
  await open(b);
  expect(editor().textContent).toBe("");
  expect(fixture.container.textContent).not.toContain("Thread ·");
  expect(fixture.container.textContent).not.toContain("Replying to");
  await type("keep B");
  await open(other);
  await type("other account");
  await act(async () => accept());
  expect(text(a)).toBe("");
  expect(text(b)).toBe("keep B");
  expect(text(other)).toBe("other account");
  expect(bridge.sendMessage).not.toHaveBeenCalled();

  changeDraft(b.clientId, b.roomId, { reply: { ...reply, remote_event_id: "$b1" } }, "$b");
  await flushAllDrafts();
  useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
  await open(b);
  expect(editor().textContent).toBe("keep B");
  expect(fixture.container.textContent).toContain("Peer");
  expect(storage.get(JSON.stringify([a.clientId, a.roomId, null]))?.text).toBe("room draft");
});

it("sends a picked GIF to its thread while preserving the current text and the room draft", async () => {
  const url = "https://example.org/selected.gif";
  changeDraft(a.clientId, a.roomId, { text: "room draft" });
  await open(a);
  await type("unfinished thread message");
  await act(async () => fixture.container.querySelector<HTMLButtonElement>('button[aria-label="GIF picker"]')!.click());
  vi.mocked(bridge.sendThreadMessage).mockImplementationOnce(async (_view, _generation, id) => {
    expect(storage.get(recordKey)).toMatchObject({ text: "unfinished thread message", submission: { id, gifUrl: url } });
  });
  await act(async () => button("Choose a GIF")!.click());
  expect(bridge.sendThreadMessage).toHaveBeenCalledExactlyOnceWith({ clientId: a.clientId, roomId: a.roomId, scope: a.scope },
    2, expect.any(String), url, null, null, []);
  expect(editor().textContent).toBe("unfinished thread message");
  expect(text(a)).toBe("unfinished thread message");
  expect(useDraftStore.getState().entries[draftKey(a.clientId, a.roomId)]?.draft.text).toBe("room draft");
  expect(bridge.sendMessage).not.toHaveBeenCalled();
});

it("completes the shared /gif command in the selected thread", async () => {
  await open(b);
  await type("/gif cat");
  expect(send().disabled).toBe(true);
  await act(async () => button("Choose a matching GIF")!.click());
  expect(bridge.sendThreadMessage).toHaveBeenCalledExactlyOnceWith({ clientId: b.clientId, roomId: b.roomId, scope: b.scope },
    2, expect.any(String), "https://example.org/compact.gif", null, null, []);
  expect(text(b)).toBe("");
  expect(bridge.sendMessage).not.toHaveBeenCalled();
});

it("keeps a scoped failure and its text, disables send for an unavailable root and retries the original draft", async () => {
  await open(a);
  await type("recover A");
  vi.mocked(bridge.sendThreadMessage).mockRejectedValueOnce(new Error("denied"));
  await act(async () => { send().click(); });
  expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain("this thread");
  await open(b);
  expect(fixture.container.querySelector('[role="alert"]')).toBeNull();
  await open(a, false);
  expect(editor().textContent).toBe("recover A");
  expect(send().disabled).toBe(true);
  await open(a);
  await act(async () => { editor().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(2);
  const [first, retry] = vi.mocked(bridge.sendThreadMessage).mock.calls;
  expect(retry).toEqual(first!.map((arg, i) => i === 2 ? expect.any(String) : arg));
  expect(retry![2]).not.toBe(first![2]);
  expect(editor().textContent).toBe("");
});

it("restarts with a durable handoff after IPC loss, checks its UUID and offers no second Send", async () => {
  await open(a);
  await type("handoff fixture");
  let persisted: LocalDraft | undefined;
  vi.mocked(bridge.sendThreadMessage).mockImplementationOnce(async (_view, _generation, id) => {
    persisted = storage.get(recordKey);
    expect(persisted?.submission?.id).toBe(id);
    expect(persisted?.text).toBe("handoff fixture");
    throw new Error("lost acknowledgement");
  });
  vi.mocked(bridge.checkThreadSubmission).mockRejectedValueOnce(new Error("IPC unavailable")).mockResolvedValue("unknown");
  await act(async () => send().click());
  expect(editor().getAttribute("aria-readonly") === "true").toBe(true);
  expect(send().disabled).toBe(true);
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(1);
  expect(button("Keep as editable draft")).toBeUndefined();
  await act(async () => recoverDraft(a.clientId, a.roomId, a.scope.root_event_id));
  expect(storage.get(recordKey)?.submission?.id).toBe(persisted!.submission!.id);

  await open(b);
  useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
  await open(a);
  expect(editor().textContent).toBe("handoff fixture");
  expect(fixture.container.textContent).toContain("Delivery is unconfirmed");
  vi.mocked(bridge.checkThreadSubmission).mockResolvedValueOnce("accepted");
  await act(async () => { const check = button("Check delivery")!; check.focus(); check.click(); });
  expect(document.activeElement).toBe(editor());
  expect(bridge.checkThreadSubmission).toHaveBeenLastCalledWith(
    { clientId: a.clientId, roomId: a.roomId, scope: a.scope }, persisted!.submission!.id);
  expect(editor().textContent).toBe("");
  expect(storage.get(recordKey)?.submission).toBeUndefined();
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(1);
});

it("recovers a restored unsent draft and its selected reply after the secure handoff write fails", async () => {
  const reply = { remote_event_id: "$chosen", sender_id: "@peer:fixture", sender_name: "Peer" };
  storage.set(recordKey, { version: 2, roomId: a.roomId, threadRootId: a.scope.root_event_id, text: "keep this",
    reply, revision: 5, updatedAt: 1 });
  await open(a);
  beforeWrite.mockImplementationOnce(() => { throw new Error("secure storage unavailable"); });
  await act(async () => send().click());
  expect(bridge.sendThreadMessage).not.toHaveBeenCalled();
  expect(editor().textContent).toBe("keep this");
  await act(async () => button("Start a new saved draft")!.click());
  expect(editor().textContent).toBe("keep this");
  expect(storage.get(recordKey)).toMatchObject({ text: "keep this", reply });
  await act(async () => send().click());
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(1);
  expect(vi.mocked(bridge.sendThreadMessage).mock.calls[0]?.[5]).toBe("$chosen");
});

it.each(["", "new work"])("recovers only the current editor after an accepted clear fails to persist (%s)", async (newText) => {
  await open(a);
  await type("already accepted");
  beforeWrite.mockImplementation((draft) => {
    if (draft.text === "") throw new Error("secure storage unavailable");
  });
  await act(async () => send().click());
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(1);
  expect(editor().textContent).toBe("");
  expect(storage.get(recordKey)?.submission).toBeDefined();
  beforeWrite.mockReset();
  if (newText) await type(newText);
  await act(async () => button("Start a new saved draft")!.click());
  expect(editor().textContent).toBe(newText);
  expect(storage.get(recordKey)).toMatchObject({ text: newText, reply: null });
  expect(send().disabled).toBe(!newText);
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(1);
});

it("archives successive unknowns without resending, checks an old UUID independently and sends new text once", async () => {
  await open(a);
  const reply = { remote_event_id: "$chosen", sender_id: "@peer:fixture", sender_name: "Peer" };
  await act(async () => changeDraft(a.clientId, a.roomId, { reply }, a.scope.root_event_id));
  vi.mocked(bridge.sendThreadMessage).mockRejectedValue(new Error("IPC unavailable"));
  vi.mocked(bridge.checkThreadSubmission).mockRejectedValue(new Error("cannot reach native"));
  for (const body of ["first uncertainty", "second uncertainty"]) {
    await type(body);
    await act(async () => send().click());
    if (body === "first uncertainty") {
      beforeArchive.mockImplementationOnce(() => { throw new Error("locked"); });
      await act(async () => button("Start a blank draft")!.click());
      expect(editor().getAttribute("aria-readonly") === "true").toBe(true);
      expect(editor().textContent).toBe(body);
      expect(fixture.container.textContent).toContain("Couldn’t archive");
    }
    await act(async () => button("Start a blank draft")!.click());
    expect(editor().textContent).toBe("");
    expect(editor().getAttribute("aria-readonly") === "true").toBe(false);
    expect(send().disabled).toBe(true);
    expect(storage.get(recordKey)?.reply).toBeNull();
  }
  const [first, second] = archives.get(recordKey)!;
  expect(first).toMatchObject({ text: "first uncertainty", reply });
  expect(second).toMatchObject({ text: "second uncertainty", reply: null });
  expect(first!.submission.id).not.toBe(second!.submission.id);
  await open(b);
  useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
  await open(a);
  expect(fixture.container.textContent).toContain("Saved submissions (2)");
  const oldRow = fixture.container.querySelector<HTMLLIElement>("details li")!;
  expect(oldRow.textContent).toContain("$chosen");
  expect(oldRow.querySelector("textarea")?.readOnly).toBe(true);
  await act(async () => oldRow.querySelectorAll("button")[1]!.click());
  expect(writeClipboardText).toHaveBeenCalledWith("first uncertainty");
  let answer!: (state: "accepted") => void;
  vi.mocked(bridge.checkThreadSubmission).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  await act(async () => oldRow.querySelector("button")!.click());
  expect(vi.mocked(bridge.checkThreadSubmission).mock.lastCall?.[1]).toBe(first!.submission.id);
  await type("separate new message");
  await act(async () => answer("accepted"));
  expect(editor().textContent).toBe("separate new message");
  expect(oldRow.textContent).toContain("Accepted by the send queue");
  vi.mocked(bridge.sendThreadMessage).mockResolvedValue(undefined);
  await act(async () => send().click());
  const calls = vi.mocked(bridge.sendThreadMessage).mock.calls;
  expect(calls.map((call) => call[3])).toEqual(["first uncertainty", "second uncertainty", "separate new message"]);
  expect(new Set(calls.map((call) => call[2])).size).toBe(3);
  expect(calls[2]![5]).toBeNull();
  expect(archives.get(recordKey)).toEqual([first, second]);
});

it("previews a picked file in A and keeps it there across pane and account switches (T4)", async () => {
  await open(a);
  const picker = fixture.container.querySelector<HTMLInputElement>('input[type="file"]');
  expect(picker, "thread A exposes the desktop file picker").not.toBeNull();
  const file = new File(["scoped bytes"], "t4-origin.txt", { type: "text/plain" });
  Object.defineProperty(picker!, "files", { configurable: true, value: [file] });
  await act(async () => picker!.dispatchEvent(new Event("change", { bubbles: true })));
  expect(fixture.container.textContent).toContain(file.name);
  await open(b);
  expect(fixture.container.textContent).not.toContain(file.name);
  await open(other);
  expect(fixture.container.textContent).not.toContain(file.name);
  await open(a);
  expect(fixture.container.textContent).toContain(file.name);
  const remove = fixture.container.querySelector<HTMLButtonElement>('[aria-label="Remove t4-origin.txt"]');
  await act(async () => remove!.click());
  expect(fixture.container.textContent).not.toContain(file.name);
  expect(bridge.sendThreadMessage).not.toHaveBeenCalled();
});

it("clears the editor without locking controls during a fast send, clears pending before post-send flush, and preserves buffered typing", async () => {
  try {
    await open(a);
    const reply = { remote_event_id: "$r1", sender_id: "@peer:fixture", sender_name: "Peer" };
    await act(async () => changeDraft(a.clientId, a.roomId, { reply }, "$a"));
    const picker = fixture.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(picker, "files", { configurable: true, value: [new File(["queued"], "note.txt", { type: "text/plain" })] });
    await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
    await type("first message");

    let acceptSend!: () => void;
    vi.mocked(bridge.sendThreadMessage).mockReturnValueOnce(new Promise((resolve) => { acceptSend = resolve; }));
    await act(async () => { send().click(); });

    expect(editor().getAttribute("contenteditable")).toBe("true");
    expect(editor().getAttribute("aria-readonly")).toBeNull();
    expect(editor().textContent).toBe("");
    expect(fixture.container.textContent).not.toContain("Replying to Peer");
    expect(fixture.container.textContent).not.toContain("original thread is unavailable");
    expect(fixture.container.querySelector<HTMLButtonElement>('button[aria-label="GIF picker"]')?.disabled).toBe(false);
    expect(fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Emoji picker"]')?.disabled).toBe(false);
    expect(fixture.container.querySelector('button[aria-label="Sending"]')).toBeNull();
    expect(send().disabled).toBe(true);
    expect(storage.get(recordKey)?.text).toBe("first message");

    await type("next message");
    expect(editor().textContent).toBe("next message");
    expect(storage.get(recordKey)?.text).toBe("first message");

    let phaseDuringPostFlush: string | undefined = "sentinel";
    beforeWrite.mockImplementation((draft) => {
      if (!draft.submission) {
        phaseDuringPostFlush = useDraftStore.getState().submissions[draftKey(a.clientId, a.roomId, "$a")];
      }
    });
    await act(async () => acceptSend());
    expect(phaseDuringPostFlush).toBeUndefined();
    expect(editor().textContent).toBe("next message");
    expect(text(a)).toBe("next message");
  } finally {
    useThreadFiles.setState({ files: {} });
  }
});

it("shows the pending spinner only if a thread send stalls past the reveal delay", async () => {
  vi.useFakeTimers();
  try {
    await open(a);
    await type("slow send");
    let acceptSend!: () => void;
    vi.mocked(bridge.sendThreadMessage).mockReturnValueOnce(new Promise((resolve) => { acceptSend = resolve; }));
    await act(async () => { send().click(); });
    expect(fixture.container.querySelector('button[data-composer-send-pending="true"]')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(fixture.container.querySelector('button[data-composer-send-pending="true"]')).not.toBeNull();
    await act(async () => acceptSend());
    expect(fixture.container.querySelector('button[data-composer-send-pending="true"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("handles a rapid second send during the first post-send flush without false failure and preserves buffered DOM continuity", async () => {
  await open(a);
  await type("first");
  let acceptFirst!: () => void;
  let acceptSecond!: () => void;
  vi.mocked(bridge.sendThreadMessage)
    .mockReturnValueOnce(new Promise((resolve) => { acceptFirst = resolve; }))
    .mockReturnValueOnce(new Promise((resolve) => { acceptSecond = resolve; }));
  await act(async () => { send().click(); });
  await type("second");

  const observed: string[] = [];
  const origReplace = Element.prototype.replaceChildren;
  const replaceSpy = vi.spyOn(Element.prototype, "replaceChildren").mockImplementation(function (this: Element, ...nodes) {
    origReplace.apply(this, nodes);
    if (this === editor()) observed.push(this.textContent ?? "");
  });
  try {
    await act(async () => acceptFirst());
    expect(observed).not.toContain("");
  } finally {
    replaceSpy.mockRestore();
  }
  expect(editor().textContent).toBe("second");

  // Simulate unresolved post-send flush from the first send when triggering a rapid second send.
  const keyA = draftKey(a.clientId, a.roomId, "$a");
  useDraftStore.setState((state) => ({
    entries: { ...state.entries, [keyA]: { ...state.entries[keyA]!, resolvedSubmissionId: "prev-id", dirty: true } },
  }));
  await act(async () => { send().click(); });
  expect(editor().textContent).toBe("");
  await type("third");
  expect(useDraftStore.getState().submissions[keyA]).toBe("pending");
  await act(async () => acceptSecond());
  expect(useDraftStore.getState().submissions[keyA]).toBeUndefined();
  expect(editor().textContent).toBe("third");
  expect(text(a)).toBe("third");
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(2);
});

it("does not leak buffered typing across an unkeyed target switch", async () => {
  const renderUnkeyed = (view: ThreadTarget) => fixture.root.render(
    <ThreadComposer target={view} generation={2} inputRef={input} emojiEntries={[]} original={textEvent({ id: view.scope.root_event_id })} />,
  );
  await act(async () => renderUnkeyed(a));
  await type("sending in A");
  let acceptA!: () => void;
  vi.mocked(bridge.sendThreadMessage).mockReturnValueOnce(new Promise((resolve) => { acceptA = resolve; }));
  await act(async () => { send().click(); });
  await type("secret draft in A");
  await act(async () => renderUnkeyed(b));
  expect(editor().textContent).toBe("");
  expect(text(b)).toBe("");
  await act(async () => acceptA());
  expect(text(b)).toBe("");
});

it("ignores external draft mutations during a pending resolved-submission pre-send flush", async () => {
  await open(a);
  await type("unsent-second");
  const keyA = draftKey(a.clientId, a.roomId, "$a");
  useDraftStore.setState((state) => ({
    entries: { ...state.entries, [keyA]: { ...state.entries[keyA]!, resolvedSubmissionId: "prev-id", dirty: true } },
  }));
  let acceptSecond!: () => void;
  vi.mocked(bridge.sendThreadMessage).mockReturnValueOnce(new Promise((resolve) => { acceptSecond = resolve; }));
  await act(async () => {
    send().click();
    changeDraft(a.clientId, a.roomId, { reply: { remote_event_id: "$r2", sender_id: "@peer:fixture", sender_name: "Peer" } }, "$a");
  });
  await type("third");
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(1);
  expect(vi.mocked(bridge.sendThreadMessage).mock.calls[0]?.[3]).toBe("unsent-second");
  await act(async () => acceptSecond());
  expect(editor().textContent).toBe("third");
  expect(text(a)).toBe("third");
});

it("sends /me as an emote in a thread, preserves the draft on failure, and disables send when the root is unavailable", async () => {
  await open(a);
  await type("/me waves **happily**");
  expect(send().disabled).toBe(false);

  vi.mocked(bridge.sendThreadMessage).mockRejectedValueOnce(new Error("denied"));
  await act(async () => { send().click(); });
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(1);
  expect(bridge.sendThreadMessage).toHaveBeenCalledWith(
    { clientId: a.clientId, roomId: a.roomId, scope: a.scope },
    2,
    expect.any(String),
    "waves **happily**",
    "waves <strong>happily</strong>",
    null,
    [],
    true,
  );
  expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain("this thread");
  expect(text(a)).toBe("/me waves **happily**");
  expect(bridge.sendMessage).not.toHaveBeenCalled();

  await open(a, false);
  expect(send().disabled).toBe(true);

  await open(a);
  expect(send().disabled).toBe(false);
  await act(async () => { send().click(); });
  expect(bridge.sendThreadMessage).toHaveBeenCalledTimes(2);
  expect(bridge.sendThreadMessage).toHaveBeenLastCalledWith(
    { clientId: a.clientId, roomId: a.roomId, scope: a.scope },
    2,
    expect.any(String),
    "waves **happily**",
    "waves <strong>happily</strong>",
    null,
    [],
    true,
  );
  expect(text(a)).toBe("");
  expect(bridge.sendMessage).not.toHaveBeenCalled();
});

it("executes /kick and /ban from a thread composer without sending a thread message", async () => {
  await open(a);
  await type("/kick @bob:fixture spamming");
  await act(async () => { send().click(); });
  expect(bridge.kickRoomUser).toHaveBeenCalledWith(a.clientId, a.roomId, "@bob:fixture", "spamming");
  expect(text(a)).toBe("");
  expect(bridge.sendThreadMessage).not.toHaveBeenCalled();

  await type("/ban @bob:fixture");
  await act(async () => { send().click(); });
  expect(bridge.banRoomUser).toHaveBeenCalledWith(a.clientId, a.roomId, "@bob:fixture", null);
  expect(text(a)).toBe("");
  expect(bridge.sendThreadMessage).not.toHaveBeenCalled();
});

it("filters /kick and /ban in thread slash command autocomplete based on permissions", async () => {
  const basePermissions = {
    can_ban: false,
    can_change_roles: false,
    can_change_visibility: false,
    can_edit_avatar: false,
    can_edit_children: false,
    can_edit_emoticons: false,
    can_edit_name: false,
    can_edit_topic: false,
    can_enable_e2ee: false,
    can_invite: false,
    can_kick: false,
    can_redact_others: false,
    can_send_message: true,
    can_upgrade_room: false,
  };
  const renderWithPermissions = (permissions: typeof basePermissions) => act(async () => {
    fixture.root.render(
      <ThreadComposer
        target={a}
        generation={2}
        permissions={permissions}
        inputRef={input}
        emojiEntries={[]}
        original={textEvent({ id: a.scope.root_event_id })}
      />,
    );
  });

  await renderWithPermissions(basePermissions);
  await type("/");

  const restrictedOptions = Array.from(fixture.container.querySelectorAll("[data-composer-autocomplete-option]"))
    .map((option) => option.textContent ?? "");
  expect(restrictedOptions.some((label) => label.includes("/kick"))).toBe(false);
  expect(restrictedOptions.some((label) => label.includes("/ban"))).toBe(false);
  expect(restrictedOptions.some((label) => label.includes("/me"))).toBe(true);

  await renderWithPermissions({ ...basePermissions, can_kick: true, can_ban: true });
  const allowedOptions = Array.from(fixture.container.querySelectorAll("[data-composer-autocomplete-option]"))
    .map((option) => option.textContent ?? "");
  expect(allowedOptions.some((label) => label.includes("/kick"))).toBe(true);
  expect(allowedOptions.some((label) => label.includes("/ban"))).toBe(true);
});

it("executes multiline /me and /kick in threads without leaking them as plain text", async () => {
  vi.mocked(bridge.kickRoomUser).mockReset().mockResolvedValue(undefined);
  await open(a);

  await type("/kick @troll:fixture line 1\nline 2");
  await act(async () => send().click());
  expect(bridge.kickRoomUser).toHaveBeenCalledWith(a.clientId, a.roomId, "@troll:fixture", "line 1\nline 2");
  expect(bridge.sendThreadMessage).not.toHaveBeenCalled();

  await type("/me dances\nand sings");
  await act(async () => send().click());
  expect(bridge.sendThreadMessage).toHaveBeenCalledWith(
    { clientId: a.clientId, roomId: a.roomId, scope: a.scope },
    2,
    expect.any(String),
    "dances\nand sings",
    null,
    null,
    [],
    true,
  );
});
