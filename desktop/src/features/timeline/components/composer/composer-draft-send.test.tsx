// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changeDraft, draftKey, useDraftStore } from "../../state/draft-store";
import { cleanupComposerTestDom, Composer, type ComposerTestDom, mockSendMessage, mockSendUploadedAttachment, setupComposerTestDom } from "./composer-test-harness";

let dom: ComposerTestDom;
let onMessageSent = vi.fn<() => void>();
beforeEach(() => { dom = setupComposerTestDom(); onMessageSent = vi.fn<() => void>(); });
afterEach(async () => { await cleanupComposerTestDom(dom); });
async function mount() {
  await act(async () => dom.root.render(<Composer clientId="client" roomId="!room" replyingTo={null}
    onClearReply={vi.fn()} onScrollToBottom={vi.fn()} onMessageSent={onMessageSent}
    effectiveEmojiEntries={[]} emoticonMap={new Map()} customGifResults={[]} />));
}
const text = () => useDraftStore.getState().entries[draftKey("client", "!room")]?.draft.text;
async function submit() { await act(async () => dom.container.querySelector('[data-testid="submit"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }))); }

it("preserves newer typing when an accepted send finishes", async () => {
  let accept!: (value: string) => void;
  mockSendMessage.mockReturnValue(new Promise((resolve) => { accept = resolve; }));
  await mount();
  await act(async () => changeDraft("client", "!room", { text: "Submitted **message**" }));
  await submit(); expect(mockSendMessage).toHaveBeenCalledOnce();
  expect(onMessageSent).not.toHaveBeenCalled();
  await act(async () => changeDraft("client", "!room", { text: "Newer unfinished message", cursorPosition: 5 }));
  await act(async () => accept("$accepted"));
  expect(onMessageSent).toHaveBeenCalledOnce();
  expect(useDraftStore.getState().entries[draftKey("client", "!room")]?.draft).toMatchObject({ text: "Newer unfinished message", cursorPosition: 5 });
  expect(dom.container.querySelector('[data-testid="mock-editor"]')?.getAttribute("data-value")).toBe("Newer unfinished message");
});

it("retains the submitted text when sending fails", async () => {
  mockSendMessage.mockRejectedValue(new Error("offline"));
  await mount(); await act(async () => changeDraft("client", "!room", { text: "Recoverable text" }));
  await submit(); expect(mockSendMessage).toHaveBeenCalledOnce(); expect(text()).toBe("Recoverable text");
  expect(onMessageSent).not.toHaveBeenCalled();
});

it("preserves a newer caption and reply while an attachment send is pending", async () => {
  let accept!: (value: string) => void;
  mockSendUploadedAttachment.mockReturnValue(new Promise((resolve) => { accept = resolve; }));
  await mount();
  const input = dom.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["file"], "note.txt", { type: "text/plain" })] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect(onMessageSent).not.toHaveBeenCalled();
  await act(async () => changeDraft("client", "!room", { text: "Submitted caption" }));
  await submit(); expect(mockSendUploadedAttachment).toHaveBeenCalledOnce();
  expect(onMessageSent).not.toHaveBeenCalled();
  const reply = { remote_event_id: "$new-reply", sender_id: "@user:example.org", sender_name: "User" };
  await act(async () => changeDraft("client", "!room", { text: "Next caption", cursorPosition: 3, reply }));
  await act(async () => accept("$accepted"));
  expect(onMessageSent).toHaveBeenCalledOnce();
  expect(useDraftStore.getState().entries[draftKey("client", "!room")]?.draft).toMatchObject({ text: "Next caption", cursorPosition: 3, reply });
});

it.each([false, true])("keeps newer text and reply after a pending GIF send (compact=%s)", async (compact) => {
  let accept!: (value: string) => void;
  mockSendMessage.mockReturnValue(new Promise((resolve) => { accept = resolve; }));
  await mount();
  await act(async () => changeDraft("client", "!room", { text: compact ? "/gif test" : "Unrelated draft" }));
  if (!compact) await act(async () => dom.container.querySelector('button[aria-label="GIF picker"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  const selector = compact ? '[data-testid="compact-gif-picker-content"]' : '[data-testid="gif-picker-content"]';
  expect(dom.container.querySelector(selector)).not.toBeNull();
  await act(async () => dom.container.querySelector(selector)?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  expect(mockSendMessage).toHaveBeenCalledOnce();
  expect(onMessageSent).not.toHaveBeenCalled();
  const reply = { remote_event_id: "$next", sender_id: "@user:example.org", sender_name: "User" };
  await act(async () => changeDraft("client", "!room", { text: "Next message", cursorPosition: 4, reply }));
  await act(async () => accept("$accepted"));
  expect(onMessageSent).toHaveBeenCalledOnce();
  expect(useDraftStore.getState().entries[draftKey("client", "!room")]?.draft).toMatchObject({ text: "Next message", cursorPosition: 4, reply });
});

it("reports acceptance of a queued message without a server event ID", async () => {
  mockSendMessage.mockResolvedValue("");
  await mount();
  await act(async () => changeDraft("client", "!room", { text: "Queued message" }));
  expect(onMessageSent).not.toHaveBeenCalled();
  await submit();
  expect(onMessageSent).toHaveBeenCalledOnce();
});
