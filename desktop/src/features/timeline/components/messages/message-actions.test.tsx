// @vitest-environment happy-dom
import { createElement } from "react";
import type { ButtonHTMLAttributes } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scopedEmoticonUrl } from "@/shared/media-thumbnail-cache-url";
import type { TimelineEventData } from "@/core/types";
import type { RenderedEmoticon } from "../emoticons/emoticon-rendering";
import type { QuickReactionItem } from "../emoji-mart-frequent";
import { MessageInlineActions, ReplyPreview, TimelineEventCopyJsonButton } from "./message-actions";

function quickReaction(key: string): QuickReactionItem {
  return { wireKey: key, frequentToken: key, label: key };
}

const clipboardMocks = vi.hoisted(() => ({
  writeClipboardText: vi.fn(),
  error: vi.fn(),
  getTimelineEventRawJson: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: clipboardMocks.error } }));

vi.mock("@/core/bridge/rooms", () => ({
  getTimelineEventRawJson: clipboardMocks.getTimelineEventRawJson,
}));

vi.mock("@/lib/clipboard", () => ({
  writeClipboardText: clipboardMocks.writeClipboardText,
}));

vi.mock("@/components/ui/button", () => ({
  Button: (props: ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", props, props.children),
}));

function makeEvent(eventId = "$event"): TimelineEventData {
  return {
    timeline_item_id: eventId,
    event_or_transaction_id: eventId,
    remote_event_id: eventId,
  } as TimelineEventData;
}

function makeReplyEvent(): TimelineEventData {
  return {
    ...makeEvent("$reply"),
    sender_id: "@dicky:example.com",
    sender_name: "Dicky Smabers",
    sender_avatar_url: null,
    content: {
      type: "Text",
      body: "\"dan kost me dat 18k ofzo, aan advocaat kosten en weetik het wat, maar dan geef ik die liever aan jou\"",
      formatted_body: null,
      format: null,
    },
  } as TimelineEventData;
}

describe("MessageInlineActions", () => {
  let container: HTMLDivElement;
  let root: Root;
  let roomEmoticonMap: ReadonlyMap<string, RenderedEmoticon>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    window.localStorage.clear();
    clipboardMocks.writeClipboardText.mockReset();
    clipboardMocks.error.mockReset();
    roomEmoticonMap = new Map();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it("renders provided quick reactions and dispatches reaction toggles", async () => {
    const onToggleReaction = vi.fn();
    const onOpenPicker = vi.fn();

    await act(async () => {
      root.render(
        createElement(MessageInlineActions, {
          clientId: "client-1",
          roomId: "!room:example.com",
          event: makeEvent("$abc"),
          visible: true,
          isPickerOpen: false,
          developerMode: false,
          canReact: true,
          quickReactions: [quickReaction("😀"), quickReaction("😘"), quickReaction("❤️")],
          roomEmoticonMap,
          onToggleReaction,
          onReply: null,
          onEdit: null,
          onOpenPicker,
          onRedact: null,
          onRequestRedact: null,
          canRedact: false,
        }),
      );
    });

    const reactionButtons = Array.from(container.querySelectorAll("button")).filter((button) =>
      /^React with /.test(button.title),
    );
    expect(reactionButtons.map((button) => button.title)).toEqual([
      "React with 😀",
      "React with 😘",
      "React with ❤️",
    ]);

    await act(async () => {
      reactionButtons[0]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      reactionButtons[1]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      reactionButtons[2]?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onToggleReaction).toHaveBeenNthCalledWith(1, "$abc", "😀");
    expect(onToggleReaction).toHaveBeenNthCalledWith(2, "$abc", "😘");
    expect(onToggleReaction).toHaveBeenNthCalledWith(3, "$abc", "❤️");
  });

  it("renders custom quick reactions as emoticon images using portable mxc:// wire keys without leaking raw mxc:// labels", async () => {
    const onToggleReaction = vi.fn();
    roomEmoticonMap = new Map([
      ["blobcat", {
        shortcode: "blobcat",
        src: "mxc://example.com/blobcat",
        portableMxcUrl: "mxc://example.com/blobcat",
        mxcUrls: ["mxc://example.com/blobcat"],
        emojiId: "te_blobcat",
        sha256: null,
        hasLocalVerifiedCopy: false,
      }],
    ]);

    await act(async () => {
      root.render(
        createElement(MessageInlineActions, {
          clientId: "client-1",
          roomId: "!room:example.com",
          event: makeEvent("$custom"),
          visible: true,
          isPickerOpen: false,
          developerMode: false,
          canReact: true,
          quickReactions: [{
            wireKey: "mxc://example.com/blobcat",
            frequentToken: ":blobcat:",
            label: ":blobcat:",
            shortcode: ":blobcat:",
          }],
          roomEmoticonMap,
          onToggleReaction,
          onReply: null,
          onEdit: null,
          onOpenPicker: vi.fn(),
          onRedact: null,
          onRequestRedact: null,
          canRedact: false,
        }),
      );
    });

    const button = container.querySelector<HTMLButtonElement>('button[title="React with :blobcat:"]');
    expect(button).not.toBeNull();
    expect(button?.getAttribute("aria-label")).toBe("React with :blobcat:");
    const image = button?.querySelector<HTMLImageElement>("img");
    expect(image).not.toBeNull();
    expect(image?.getAttribute("src")).toBe(scopedEmoticonUrl("client-1", "mxc://example.com/blobcat"));
    expect(image?.alt).toBe(":blobcat:");

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onToggleReaction).toHaveBeenCalledExactlyOnceWith(
      "$custom",
      "mxc://example.com/blobcat",
      { shortcode: ":blobcat:" },
    );
    expect(JSON.parse(window.localStorage.getItem("emoji-mart.frequently") ?? "{}")).toMatchObject({
      "room-blobcat": 1,
    });
  });

  it("opens picker with event id", async () => {
    const onToggleReaction = vi.fn();
    const onOpenPicker = vi.fn();

    await act(async () => {
      root.render(
        createElement(MessageInlineActions, {
          clientId: "client-1",
          roomId: "!room:example.com",
          event: makeEvent("$picker"),
          visible: true,
          isPickerOpen: false,
          developerMode: false,
          canReact: true,
          quickReactions: [quickReaction("👍"), quickReaction("😀"), quickReaction("😘")],
          roomEmoticonMap,
          onToggleReaction,
          onReply: null,
          onEdit: null,
          onOpenPicker,
          onRedact: null,
          onRequestRedact: null,
          canRedact: false,
        }),
      );
    });

    const moreReactionsButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.getAttribute("aria-label") === "More reactions");
    expect(moreReactionsButton).toBeTruthy();

    await act(async () => {
      moreReactionsButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onOpenPicker).toHaveBeenCalledTimes(1);
    expect(onOpenPicker.mock.calls[0]?.[0]).toBe("$picker");
  });

  it("runs the edit action when provided", async () => {
    const onEdit = vi.fn();

    await act(async () => {
      root.render(
        createElement(MessageInlineActions, {
          clientId: "client-1",
          roomId: "!room:example.com",
          event: makeEvent("$edit"),
          visible: true,
          isPickerOpen: false,
          developerMode: false,
          canReact: true,
          quickReactions: [],
          roomEmoticonMap,
          onToggleReaction: vi.fn(),
          onReply: null,
          onEdit,
          onOpenPicker: vi.fn(),
          onRedact: null,
          onRequestRedact: null,
          canRedact: false,
        }),
      );
    });

    const editButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.getAttribute("aria-label") === "Edit message");
    expect(editButton).toBeTruthy();

    await act(async () => {
      editButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onEdit).toHaveBeenCalledTimes(1);
  });

  it("does not expose Matrix actions for local echoes without remote event ids", async () => {
    await act(async () => {
      root.render(
        createElement(MessageInlineActions, {
          clientId: "client-1",
          roomId: "!room:example.com",
          event: {
            ...makeEvent("txn-1"),
            remote_event_id: null,
            transaction_id: "txn-1",
          } as TimelineEventData,
          visible: true,
          isPickerOpen: false,
          developerMode: false,
          canReact: true,
          quickReactions: [quickReaction("👍"), quickReaction("😀"), quickReaction("😘")],
          roomEmoticonMap,
          onToggleReaction: vi.fn(),
          onReply: null,
          onEdit: null,
          onOpenPicker: vi.fn(),
          onRedact: null,
          onRequestRedact: null,
          canRedact: false,
        }),
      );
    });

    expect(Array.from(container.querySelectorAll("button")).some((button) =>
      /^React with /.test(button.title),
    )).toBe(false);
    expect(Array.from(container.querySelectorAll("button")).some((button) =>
      button.getAttribute("aria-label") === "More reactions",
    )).toBe(false);
  });

  it("requests shared delete confirmation and supports shift-click immediate delete", async () => {
    const onRedact = vi.fn();
    const onRequestRedact = vi.fn();

    await act(async () => {
      root.render(
        createElement(MessageInlineActions, {
          clientId: "client-1",
          roomId: "!room:example.com",
          event: makeEvent("$delete"),
          visible: true,
          isPickerOpen: false,
          developerMode: false,
          canReact: true,
          quickReactions: [],
          roomEmoticonMap,
          onToggleReaction: vi.fn(),
          onReply: null,
          onEdit: null,
          onOpenPicker: vi.fn(),
          onRedact,
          onRequestRedact,
          canRedact: true,
        }),
      );
    });

    const deleteButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.getAttribute("aria-label") === "Delete message (Shift+click to skip confirmation)");
    expect(deleteButton).toBeTruthy();

    await act(async () => {
      deleteButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onRequestRedact).toHaveBeenCalledTimes(1);
    expect(onRedact).not.toHaveBeenCalled();

    await act(async () => {
      deleteButton?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });

    expect(onRedact).toHaveBeenCalledTimes(1);
  });

  it.each(["resolve", "reject"] as const)("waits for JSON copy to %s before showing feedback", async (outcome) => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    clipboardMocks.writeClipboardText.mockReturnValue(new Promise<void>((done, fail) => { resolve = done; reject = fail; }));
    await act(async () => root.render(createElement(TimelineEventCopyJsonButton, { event: makeEvent("$deferred") })));
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    expect(container.querySelector('button[aria-label="Copied to clipboard"]')).toBeNull();
    await act(async () => {
      if (outcome === "resolve") resolve();
      else reject(new Error("private contents"));
    });
    if (outcome === "resolve") {
      expect(container.querySelector('button[aria-label="Copied to clipboard"]')).not.toBeNull();
      expect(clipboardMocks.error).not.toHaveBeenCalled();
    } else {
      expect(container.querySelector('button[aria-label="Copied to clipboard"]')).toBeNull();
      expect(clipboardMocks.error).toHaveBeenCalledWith("Could not copy to clipboard. Please try again.");
    }
  });

  it("fetches raw JSON on demand for remote events and briefly switches to a copied checkmark", async () => {
    vi.useFakeTimers();
    clipboardMocks.writeClipboardText.mockResolvedValue(undefined);
    const rawJson = { type: "m.room.message", content: { body: "Hello" } };
    clipboardMocks.getTimelineEventRawJson.mockResolvedValueOnce(rawJson);

    await act(async () => {
      root.render(createElement(TimelineEventCopyJsonButton, {
        clientId: "client-1",
        roomId: "!room:example.com",
        event: makeEvent("$copy"),
      }));
    });

    const copyButton = container.querySelector<HTMLButtonElement>('button[aria-label="Copy event JSON"]');
    expect(copyButton).not.toBeNull();

    await act(async () => {
      copyButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(clipboardMocks.getTimelineEventRawJson).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "$copy",
    );
    expect(clipboardMocks.writeClipboardText).toHaveBeenCalledWith(JSON.stringify(rawJson, null, 2));
    expect(container.querySelector('button[aria-label="Copied to clipboard"]')).not.toBeNull();
    expect(container.querySelector("svg.lucide-check")).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1_200);
    });

    expect(container.querySelector('button[aria-label="Copy event JSON"]')).not.toBeNull();
    expect(container.querySelector("svg.lucide-check")).toBeNull();
  });

  it("falls back to projected event JSON for local echoes and on-demand fetch misses", async () => {
    clipboardMocks.writeClipboardText.mockResolvedValue(undefined);
    clipboardMocks.getTimelineEventRawJson.mockClear();

    const localEcho: TimelineEventData = {
      ...makeEvent("$local:txn-1"),
      remote_event_id: null,
      transaction_id: "txn-1",
      is_remote: false,
    };

    await act(async () => {
      root.render(createElement(TimelineEventCopyJsonButton, {
        clientId: "client-1",
        roomId: "!room:example.com",
        event: localEcho,
      }));
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Copy event JSON"]')?.click();
      await Promise.resolve();
    });

    expect(clipboardMocks.getTimelineEventRawJson).not.toHaveBeenCalled();
    expect(clipboardMocks.writeClipboardText).toHaveBeenCalledWith(JSON.stringify(localEcho, null, 2));

    clipboardMocks.writeClipboardText.mockClear();
    clipboardMocks.getTimelineEventRawJson.mockRejectedValueOnce(new Error("offline"));
    const remoteEvent = makeEvent("$remote-miss");

    await act(async () => {
      root.render(createElement(TimelineEventCopyJsonButton, {
        clientId: "client-1",
        roomId: "!room:example.com",
        event: remoteEvent,
      }));
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Copy event JSON"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(clipboardMocks.getTimelineEventRawJson).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "$remote-miss",
    );
    expect(clipboardMocks.writeClipboardText).toHaveBeenCalledWith(JSON.stringify(remoteEvent, null, 2));
  });
});

describe("ReplyPreview", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("truncates long reply text within a single quoted line", async () => {
    const onScrollTo = vi.fn();

    await act(async () => {
      root.render(createElement(ReplyPreview, {
        clientId: "client-1",
        repliedTo: makeReplyEvent(),
        onScrollTo,
      }));
    });

    const button = container.querySelector("button");
    expect(button?.className).toContain("w-full");
    expect(button?.className).toContain("max-w-full");
    expect(button?.className).not.toContain("pl-8");
    expect(button?.className).toContain("overflow-visible");
    expect(button?.className).not.toContain("truncate");
    expect(button?.getAttribute("title")).toContain("Dicky Smabers: ");
    expect(button?.textContent).toContain("Dicky Smabers");
    expect(button?.textContent).toContain("dan kost me dat 18k");
    expect(button?.textContent).not.toContain("@Dicky Smabers");

    const connector = button?.querySelector("span[aria-hidden='true']");
    expect(connector?.className).toContain("-left-8");
    expect(connector?.className).toContain("top-2.5");
    expect(connector?.className).toContain("h-[1.125rem]");
    expect(connector?.className).toContain("border-l-2");
    expect(connector?.className).toContain("border-t-2");

    const quoteLine = button?.querySelector("span.relative");
    expect(quoteLine?.className).toContain("items-center");
    expect(quoteLine?.className).toContain("whitespace-nowrap");
    expect(quoteLine?.className).not.toContain("flex-wrap");

    const senderName = Array.from(button?.querySelectorAll("span") ?? [])
      .find((span) => span.textContent === "Dicky Smabers");
    expect(senderName?.className).toContain("text-primary");
    expect(senderName?.className).toContain("font-bold");
    expect(senderName?.className).toContain("truncate");
    expect(senderName?.className).toContain("underline-offset-2");
    expect(senderName?.className).toContain("hover:underline");
    expect(senderName?.className).not.toContain("group-hover:underline");
    expect(senderName?.getAttribute("style") ?? "").toBe("");

    const preview = Array.from(quoteLine?.children ?? []).at(-1);
    expect(preview?.className).toContain("truncate");
    expect(preview?.className).toContain("min-w-0");
    expect(preview?.className).toContain("underline-offset-2");
    expect(preview?.className).toContain("hover:underline");
    expect(preview?.className).not.toContain("group-hover:underline");
    expect(preview?.className).not.toContain("line-clamp-2");
    expect(preview?.className).not.toContain("break-words");

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onScrollTo).toHaveBeenCalledTimes(1);
  });
});
