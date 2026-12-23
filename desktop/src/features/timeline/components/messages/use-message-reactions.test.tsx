// @vitest-environment happy-dom
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listMessageReactions } from "@/core/bridge/rooms";
import type { MessageReactionPage, ReactionGroup } from "@/core/types";
import { useMessageReactions } from "./use-message-reactions";

vi.mock("@/core/bridge/rooms", () => ({ listMessageReactions: vi.fn() }));

const list = vi.mocked(listMessageReactions);
const alice = "@alice:example.org";
const bob = "@bob:example.org";
const charlie = "@charlie:example.org";
const group: ReactionGroup = { key: "💪", senders: [alice], count: 1, includes_self: false };
let root: Root;
let result: ReturnType<typeof useMessageReactions>;

function Reader({ live }: { live: ReactionGroup[] }) {
  const details = useMessageReactions("account", "!room:example.org", "$message", live);
  useEffect(() => { result = details; });
  return null;
}

function row(sender: string, key = "💪") {
  return { sender, key, displayName: null, avatarUrl: null };
}

beforeEach(() => {
  list.mockReset();
  root = createRoot(document.createElement("div"));
});
afterEach(async () => { await act(() => root.unmount()); });

it("merges historical reactors and live replacements without counting duplicates or restoring removals", async () => {
  let finish!: (page: MessageReactionPage) => void;
  list.mockResolvedValueOnce({ reactions: [row(alice), row(bob)], nextBatch: "older" })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(() => root.render(<Reader live={[group]} />));
  expect(result.groups).toEqual([{ key: "💪", senders: [alice, bob] }]);
  expect(result.status).toBe("loading");

  await act(() => root.render(<Reader live={[{ ...group, senders: [charlie] }]} />));
  await act(() => finish({
    reactions: [row(alice), { ...row(bob, ":wave:"), displayName: "Room nickname" }, row(bob)],
    nextBatch: null,
  }));

  expect(result.status).toBe("ready");
  expect(result.groups).toEqual([{ key: "💪", senders: [charlie, bob] }, { key: ":wave:", senders: [bob] }]);
  expect(result.profiles.get(bob)?.displayName).toBe("Room nickname");
  expect(list.mock.calls).toEqual([
    ["account", "!room:example.org", "$message", null],
    ["account", "!room:example.org", "$message", "older"],
  ]);
});

it("keeps already loaded people on error and retries from the failed page", async () => {
  list.mockResolvedValueOnce({ reactions: [row(bob)], nextBatch: "older" })
    .mockRejectedValueOnce(new Error("Disconnected"))
    .mockResolvedValueOnce({ reactions: [row(charlie)], nextBatch: null });
  await act(() => root.render(<Reader live={[group]} />));
  expect(result.status).toBe("error");
  expect(result.groups[0]?.senders).toEqual([alice, bob]);

  await act(() => result.retry());
  expect(list.mock.calls.map(call => call[3])).toEqual([null, "older", "older"]);
  expect(result.status).toBe("ready");
  expect(result.groups[0]?.senders).toEqual([alice, bob, charlie]);
});

it("stops paging when the dialog closes while a request is in flight", async () => {
  let finish!: (page: MessageReactionPage) => void;
  list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(() => root.render(<Reader live={[group]} />));
  await act(() => root.render(null));
  await act(() => finish({ reactions: [row(bob)], nextBatch: "older" }));
  expect(list).toHaveBeenCalledTimes(1);
});
