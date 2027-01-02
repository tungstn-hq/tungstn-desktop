import { describe, expect, it } from "vitest";
import type { LocalSendFailureDescriptor, TimelineEventData } from "@/core/types";
import {
  detectPurePrepend,
  reuseExistingEvent,
} from "@/features/timeline/model/timeline-equality";
import {
  clearTimelineInternPool,
  normalizeEvent,
} from "@/features/timeline/model/timeline-normalize";
import { canEditTimelineTextEvent } from "@/features/timeline/model/edit-eligibility";
import {
  remoteEchoReplacementLookupIds,
  remoteEchoTransactionId,
} from "@/features/timeline/model/timeline-local-echo-identity";

function textEvent(eventId: string, body: string): TimelineEventData {
  const transactionId = eventId.startsWith("$local:") ? eventId.slice("$local:".length) : null;
  return {
    timeline_item_id: eventId,
    event_or_transaction_id: eventId,
    remote_event_id: transactionId ? null : eventId,
    transaction_id: transactionId,
    is_remote: transactionId === null,
    local_send_state: transactionId ? "Sending" : null,
    sender_id: "@alice:example.com",
    sender_name: "Alice",
    sender_avatar_url: "mxc://avatar",
    timestamp: 1,
    content: {
      type: "Text",
      body,
      formatted_body: null,
      format: null,
    },
    status: "Synced",
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
  };
}

describe("timeline equality helpers", () => {
  it("reuses the previous event instance when the next event is semantically equal", () => {
    const previous = textEvent("$event", "hello");
    const previousById = new Map([[previous.timeline_item_id, previous]]);
    const next = { ...textEvent("$event", "hello") };

    expect(reuseExistingEvent(previousById, next)).toBe(previous);
  });

  it("updates the reaction roster when different people give the same number of reactions", () => {
    const group = { key: "💪", count: 1, includes_self: false, senders: ["@alice:example.com"] };
    const previous = { ...textEvent("$event", "hello"), reactions: [group] };
    const previousById = new Map([[previous.timeline_item_id, previous]]);
    const same = { ...previous, reactions: [{ ...group, senders: [...group.senders] }] };
    const next = { ...previous, reactions: [{ ...group, senders: ["@bob:example.com"] }] };

    expect(reuseExistingEvent(previousById, same)).toBe(previous);
    expect(reuseExistingEvent(previousById, next)).toBe(next);
  });

  it("keeps SDK send-failure revision changes observable", () => {
    const failure = {
      contract_version: 1,
      reason: { code: "identity_violations", user_ids: ["@alice:example.com"] },
      available_actions: ["retry", "verify_users", "discard"],
      failure_revision: "revision-1",
      incident_key: "incident-1",
    } satisfies LocalSendFailureDescriptor;
    const previous = {
      ...textEvent("$local:tx", "hello"),
      status: { Error: { message: "send failed" } } as const,
      local_send_state: {
        Error: {
          message: "send failed",
          is_recoverable: false,
          failure,
        },
      } as const,
    };
    const next = {
      ...previous,
      local_send_state: {
        Error: {
          ...previous.local_send_state.Error,
          failure: { ...failure, failure_revision: "revision-2" },
        },
      },
    };

    expect(reuseExistingEvent(new Map([[previous.timeline_item_id, previous]]), next)).toBe(next);
  });

  it("treats legacy omitted recoverability like the default false value", () => {
    const legacy = {
      ...textEvent("$local:tx", "hello"),
      status: { Error: { message: "send failed" } } as const,
      local_send_state: { Error: { message: "send failed" } } as const,
    };
    const current = {
      ...legacy,
      local_send_state: {
        Error: {
          message: "send failed",
          is_recoverable: false,
          failure: null,
        },
      },
    };

    expect(reuseExistingEvent(new Map([[legacy.timeline_item_id, legacy]]), current)).toBe(legacy);
  });

  it("treats an omitted legacy reply detail field like explicit null", () => {
    const withNull = textEvent("$legacy", "hello");
    const legacy = { ...withNull };
    delete legacy.reply_details;

    expect(reuseExistingEvent(new Map([[legacy.timeline_item_id, legacy]]), withNull))
      .toBe(legacy);
    expect(reuseExistingEvent(new Map([[withNull.timeline_item_id, withNull]]), legacy))
      .toBe(withNull);
  });

  it("does not conflate an omitted legacy field with an SDK-owned state", () => {
    const withNull = textEvent("$legacy", "hello");
    const legacy = { ...withNull };
    delete legacy.reply_details;
    const unavailable = {
      ...withNull,
      reply_details: { state: "Unavailable" as const },
    };

    expect(reuseExistingEvent(new Map([[legacy.timeline_item_id, legacy]]), unavailable))
      .toBe(unavailable);
  });

  it("keeps matrix-sdk-ui reply detail transitions observable", () => {
    const previous = {
      ...textEvent("$reply", "reply"),
      reply_to_event_id: "$target",
      reply_details: { state: "Unavailable" as const },
    };
    const pending = {
      ...previous,
      reply_details: { state: "Pending" as const },
    };

    expect(reuseExistingEvent(new Map([[previous.timeline_item_id, previous]]), pending))
      .toBe(pending);
  });

  it("detects a pure prepend when the new tail matches the current events", () => {
    const current = [textEvent("$b", "b"), textEvent("$c", "c")];
    const next = [textEvent("$a", "a"), ...current];

    expect(detectPurePrepend(current, next)).toBe(1);
    expect(detectPurePrepend(current, [textEvent("$x", "x"), textEvent("$y", "y")])).toBeNull();
  });

  it("treats omitted optional sticker metadata fields like explicit null", () => {
    const omitted: TimelineEventData = {
      ...textEvent("$sticker", "wave"),
      content: {
        type: "Sticker",
        body: "wave",
        url: "mxc://example/sticker",
      },
    };
    const explicitNulls: TimelineEventData = {
      ...omitted,
      content: {
        type: "Sticker",
        body: "wave",
        url: "mxc://example/sticker",
        source_json: null,
        mime_type: null,
        width: null,
        height: null,
        size: null,
        thumbnail_url: null,
        thumbnail_source_json: null,
        thumbnail_mime_type: null,
        is_animated: null,
      },
    };

    expect(reuseExistingEvent(new Map([[omitted.timeline_item_id, omitted]]), explicitNulls))
      .toBe(omitted);
    expect(reuseExistingEvent(new Map([[explicitNulls.timeline_item_id, explicitNulls]]), omitted))
      .toBe(explicitNulls);
  });

  it.each([
    ["body", { body: "updated wave" }],
    ["url", { url: "mxc://example/other-sticker" }],
    ["source_json", { source_json: JSON.stringify({ file: { url: "mxc://example/enc-2" } }) }],
    ["mime_type", { mime_type: "image/png" }],
    ["width", { width: 512 }],
    ["height", { height: 512 }],
    ["size", { size: 8192 }],
    ["thumbnail_url", { thumbnail_url: "mxc://example/thumb-2" }],
    ["thumbnail_source_json", { thumbnail_source_json: JSON.stringify({ file: { url: "mxc://example/thumb-enc-2" } }) }],
    ["thumbnail_mime_type", { thumbnail_mime_type: "image/jpeg" }],
    ["is_animated", { is_animated: false }],
  ] as const)("detects sticker content changes on %s", (_field, patch) => {
    type StickerContent = Extract<TimelineEventData["content"], { type: "Sticker" }>;
    const baseContent: StickerContent = {
      type: "Sticker",
      body: "wave",
      url: "mxc://example/sticker",
      source_json: JSON.stringify({ file: { url: "mxc://example/enc-1" } }),
      mime_type: "image/webp",
      width: 256,
      height: 256,
      size: 4096,
      thumbnail_url: "mxc://example/thumb-1",
      thumbnail_source_json: JSON.stringify({ file: { url: "mxc://example/thumb-enc-1" } }),
      thumbnail_mime_type: "image/png",
      is_animated: true,
    };
    const previous: TimelineEventData = {
      ...textEvent("$sticker", "wave"),
      content: baseContent,
    };
    const previousById = new Map([[previous.timeline_item_id, previous]]);
    const same: TimelineEventData = {
      ...previous,
      content: { ...baseContent },
    };
    const changed: TimelineEventData = {
      ...previous,
      content: { ...baseContent, ...patch },
    };

    expect(reuseExistingEvent(previousById, same)).toBe(previous);
    expect(reuseExistingEvent(previousById, changed)).toBe(changed);
  });
});

describe("timeline normalization helpers", () => {
  it("normalizes optional string fields to null and preserves reaction entries", () => {
    clearTimelineInternPool();
    const event: TimelineEventData = {
      ...textEvent("$event", "hello"),
      timeline_item_id: "$event",
      sender_avatar_url: null,
      reply_to_event_id: null,
      reactions: [
        {
          key: "👍",
          count: 1,
          senders: ["@alice:example.com"],
          includes_self: true,
        },
      ],
    };

    const normalized = normalizeEvent(event);

    expect(normalized.sender_avatar_url).toBeNull();
    expect(normalized.reply_to_event_id).toBeNull();
    expect(normalized.reactions[0]).toMatchObject({
      key: "👍",
      count: 1,
      includes_self: true,
    });
  });
});

describe("projected wire metadata helpers", () => {
  it("resolves remote transaction identity without wire raw_json", () => {
    const withTxn: TimelineEventData = {
      ...textEvent("$remote", "hello"),
      remote_transaction_id: "txn-remote-1",
    };
    const emptyTxn: TimelineEventData = {
      ...textEvent("$remote-empty", "hello"),
      remote_transaction_id: "",
    };
    const withoutTxn = textEvent("$remote-none", "hello");

    expect(remoteEchoTransactionId(withTxn)).toBe("txn-remote-1");
    expect(remoteEchoReplacementLookupIds(withTxn)).toContain("$local:txn-remote-1");
    expect(remoteEchoTransactionId(emptyTxn)).toBeNull();
    expect(remoteEchoTransactionId(withoutTxn)).toBeNull();
  });

  it("blocks editing events marked as replacements without wire raw_json", () => {
    const editable = textEvent("$editable", "hello");
    const replacement: TimelineEventData = {
      ...textEvent("$replacement", "* edited"),
      is_replacement: true,
    };

    expect(canEditTimelineTextEvent(editable, "@alice:example.com")).toBe(true);
    expect(canEditTimelineTextEvent(replacement, "@alice:example.com")).toBe(false);
  });
});
