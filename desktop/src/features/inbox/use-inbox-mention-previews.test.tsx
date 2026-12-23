// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onCoreEvent } from "@/core/bridge/events";
import { getRoomEventPreview } from "@/core/bridge/rooms";
import type { AppEvent, TimelineReplyEventData } from "@/core/types";
import { launchRoom } from "@/test/launch-fixtures";
import type { InboxRow } from "./inbox-model";
import {
  mentionPreviewKey,
  useInboxMentionPreviews,
  type MentionPreview,
} from "./use-inbox-mention-previews";

vi.mock("@/core/bridge/events", () => ({ onCoreEvent: vi.fn() }));
vi.mock("@/core/bridge/rooms", () => ({ getRoomEventPreview: vi.fn() }));

let container: HTMLDivElement;
let root: Root;
let observe: (event: AppEvent) => void;
let latest: ReadonlyMap<string, MentionPreview>;

function previewData(
  body: string,
  overrides: Partial<TimelineReplyEventData> = {},
): TimelineReplyEventData {
  return {
    sender_id: "@alice:example.org",
    sender_name: "Alice",
    sender_avatar_url: null,
    timestamp: 100,
    is_redacted: false,
    is_edited: false,
    content: { type: "Text", body, formatted_body: null, format: null },
    ...overrides,
  };
}

function makeMentionRow(clientId: string, roomId: string, eventId: string): InboxRow {
  return {
    room: launchRoom({ client_id: clientId, room_id: roomId }),
    mention: { clientId, roomId, eventId, timestamp: 100 },
    unread: 0,
    highlights: 0,
    context: roomId,
  };
}

function delayed<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function Harness({ clientId, rows, enabled }: { clientId: string; rows: InboxRow[]; enabled: boolean }) {
  latest = useInboxMentionPreviews(clientId, rows, enabled);
  return null;
}

beforeEach(() => {
  vi.resetAllMocks();
  latest = new Map();
  vi.mocked(onCoreEvent).mockImplementation((listener) => {
    observe = listener;
    return () => {};
  });
  vi.mocked(getRoomEventPreview).mockImplementation(async (_client, _room, eventId) => previewData(eventId));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function renderHarness(clientId: string, rows: InboxRow[], enabled: boolean) {
  await act(async () => root.render(<Harness clientId={clientId} rows={rows} enabled={enabled} />));
}

describe("useInboxMentionPreviews", () => {
  it("bounds concurrent preview fetches to 4 and drains queued entries as requests finish", async () => {
    const first = delayed<TimelineReplyEventData | null>();
    vi.mocked(getRoomEventPreview)
      .mockImplementation(() => new Promise(() => {}))
      .mockReturnValueOnce(first.promise);

    const rows = Array.from({ length: 7 }, (_, index) => makeMentionRow("a", "!room", `$e${index}`));
    await renderHarness("a", rows, true);

    expect(getRoomEventPreview).toHaveBeenCalledTimes(4);
    expect(latest.get(mentionPreviewKey("a", "!room", "$e0"))).toBe("loading");
    expect(latest.get(mentionPreviewKey("a", "!room", "$e6"))).toBe("loading");

    await act(async () => first.resolve(previewData("first resolved")));

    expect(getRoomEventPreview).toHaveBeenCalledTimes(5);
    expect(latest.get(mentionPreviewKey("a", "!room", "$e0"))).toMatchObject({
      content: { type: "Text", body: "first resolved" },
    });
  });

  it("caches fetched previews across tab toggles and isolates previews by clientId", async () => {
    const rowA = makeMentionRow("a", "!room", "$m1");
    const rowB = makeMentionRow("b", "!room", "$m1");
    const pendingA = delayed<TimelineReplyEventData | null>();
    vi.mocked(getRoomEventPreview).mockResolvedValueOnce(previewData("Account A preview"));

    await renderHarness("a", [rowA], true);
    expect(getRoomEventPreview).toHaveBeenCalledTimes(1);
    expect(latest.get(mentionPreviewKey("a", "!room", "$m1"))).toMatchObject({
      content: { type: "Text", body: "Account A preview" },
    });

    // Disabling hides previews without dropping the cached entry for account A.
    await renderHarness("a", [rowA], false);
    expect(latest.size).toBe(0);
    await renderHarness("a", [rowA], true);
    expect(getRoomEventPreview).toHaveBeenCalledTimes(1);
    expect(latest.get(mentionPreviewKey("a", "!room", "$m1"))).toMatchObject({
      content: { type: "Text", body: "Account A preview" },
    });

    // Switching accounts discards in-flight responses for the previous account.
    vi.mocked(getRoomEventPreview)
      .mockReturnValueOnce(pendingA.promise)
      .mockResolvedValueOnce(previewData("Account B preview"));
    await renderHarness("a", [rowA, makeMentionRow("a", "!room", "$m2")], true);
    await renderHarness("b", [rowB], true);
    await act(async () => pendingA.resolve(previewData("Stale account A")));

    expect(latest.get(mentionPreviewKey("a", "!room", "$m1"))).toBeUndefined();
    expect(latest.get(mentionPreviewKey("a", "!room", "$m2"))).toBeUndefined();
    expect(latest.get(mentionPreviewKey("b", "!room", "$m1"))).toMatchObject({
      content: { type: "Text", body: "Account B preview" },
    });
  });

  it("prevents a late fetch from reviving redacted text and refreshes edited siblings on RoomEventRedacted", async () => {
    const pending = delayed<TimelineReplyEventData | null>();
    const editedRow = makeMentionRow("a", "!room", "$edited");
    const plainRow = makeMentionRow("a", "!room", "$plain");
    const redactedRow = makeMentionRow("a", "!room", "$redacted");

    vi.mocked(getRoomEventPreview)
      .mockResolvedValueOnce(previewData("Edited v2", { is_edited: true }))
      .mockResolvedValueOnce(previewData("Plain text", { is_edited: false }))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(previewData("Reverted v1", { is_edited: false }));

    await renderHarness("a", [editedRow, plainRow, redactedRow], true);
    expect(getRoomEventPreview).toHaveBeenCalledTimes(3);

    await act(async () => {
      observe({ domain: "RoomEventRedacted", payload: { client_id: "a", room_id: "!room", event_id: "$redacted" } });
      pending.resolve(previewData("Should never appear"));
    });

    expect(latest.get(mentionPreviewKey("a", "!room", "$redacted"))).toBe("deleted");
    expect(latest.get(mentionPreviewKey("a", "!room", "$edited"))).toMatchObject({
      content: { type: "Text", body: "Reverted v1" },
    });
    expect(latest.get(mentionPreviewKey("a", "!room", "$plain"))).toMatchObject({
      content: { type: "Text", body: "Plain text" },
    });
    // Only the edited sibling was re-fetched; the unedited sibling stayed cached.
    expect(getRoomEventPreview).toHaveBeenCalledTimes(4);
  });

  it("re-enqueues only affected entries on RoomPreviewChanged and all active entries on ResyncNeeded", async () => {
    const lockedRow = makeMentionRow("a", "!room", "$locked");
    const okRow = makeMentionRow("a", "!room", "$ok");
    const encrypted = previewData("", {
      content: { type: "Encrypted", cause: "missing_room_key", reason: "Missing key" },
    });

    vi.mocked(getRoomEventPreview)
      .mockResolvedValueOnce(encrypted)
      .mockResolvedValueOnce(previewData("Already readable"))
      .mockResolvedValueOnce(previewData("Decrypted now"))
      .mockResolvedValueOnce(previewData("Resynced locked"))
      .mockResolvedValueOnce(previewData("Resynced ok"));

    await renderHarness("a", [lockedRow, okRow], true);
    expect(getRoomEventPreview).toHaveBeenCalledTimes(2);

    // Room-wide key recovery re-fetches Encrypted/unavailable/loading entries only.
    await act(async () => observe({
      domain: "RoomPreviewChanged",
      payload: { client_id: "a", room_id: "!room", event_id: null },
    }));
    expect(getRoomEventPreview).toHaveBeenCalledTimes(3);
    expect(latest.get(mentionPreviewKey("a", "!room", "$locked"))).toMatchObject({
      content: { type: "Text", body: "Decrypted now" },
    });

    // ResyncNeeded re-enqueues all active mention previews.
    await act(async () => observe({ domain: "ResyncNeeded", payload: { missed_events: 2 } }));
    expect(getRoomEventPreview).toHaveBeenCalledTimes(5);
    expect(latest.get(mentionPreviewKey("a", "!room", "$locked"))).toMatchObject({
      content: { type: "Text", body: "Resynced locked" },
    });
    expect(latest.get(mentionPreviewKey("a", "!room", "$ok"))).toMatchObject({
      content: { type: "Text", body: "Resynced ok" },
    });
  });

  it("evicts invalidated cache entries while disabled without fetching until re-enabled", async () => {
    const row = makeMentionRow("a", "!room", "$m1");
    vi.mocked(getRoomEventPreview)
      .mockResolvedValueOnce(previewData("Before edit"))
      .mockResolvedValueOnce(previewData("After edit"));

    await renderHarness("a", [row], true);
    expect(getRoomEventPreview).toHaveBeenCalledTimes(1);

    await renderHarness("a", [row], false);
    await act(async () => observe({
      domain: "RoomPreviewChanged",
      payload: { client_id: "a", room_id: "!room", event_id: "$m1" },
    }));
    expect(getRoomEventPreview).toHaveBeenCalledTimes(1);

    await renderHarness("a", [row], true);
    expect(getRoomEventPreview).toHaveBeenCalledTimes(2);
    expect(latest.get(mentionPreviewKey("a", "!room", "$m1"))).toMatchObject({
      content: { type: "Text", body: "After edit" },
    });
  });
});
