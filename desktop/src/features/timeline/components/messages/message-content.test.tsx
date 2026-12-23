// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventData } from "@/core/types";
import { useRtcCallStore } from "@/features/voice";
import { useClientStore } from "@/stores/client-store";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { clearTextMessageLinkPreviewCache } from "../../renderers/text/link-preview";
import { MessageContent } from "./message-content";

const mockFetchUrlPreview = vi.fn();
const mockOpenSecuritySetup = vi.fn();

vi.mock("@/features/verification", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/features/verification")>(),
  openSecuritySetup: (...args: unknown[]) => mockOpenSecuritySetup(...args),
}));

vi.mock("@/core/bridge/media", () => ({
  fetchUrlPreview: (...args: unknown[]) => mockFetchUrlPreview(...args),
}));

type RtcNotificationContent = Extract<
  TimelineEventData["content"],
  { type: "RtcNotification" }
>;

function rtcNotificationEvent(
  senderId: string,
  content: RtcNotificationContent,
): TimelineEventData {
  return {
    timeline_item_id: `timeline:${senderId}:${content.declined_by_user_ids.join(",")}`,
    event_or_transaction_id: "$call:example.org",
    remote_event_id: "$call:example.org",
    transaction_id: null,
    is_remote: true,
    local_send_state: null,
    sender_id: senderId,
    sender_name: senderId === "@me:example.org" ? "Me" : "Alice",
    sender_avatar_url: null,
    timestamp: 1_700_000_000_000,
    content,
    status: "Synced",
    is_edited: false,
    reactions: [],
    reply_to_event_id: null,
    reply_details: null,
    is_redacted: false,
    mentioned_user_ids: [],
    room_mention: false,
    raw_json: null,
  };
}

function messageContentProps(event: TimelineEventData) {
  return {
    clientId: "client-1",
    roomId: "!room:example.org",
    event,
    senderName: event.sender_name,
    roomEmoticonMap: new Map(),
    autoplayGifs: false,
    collapseImagesByDefault: false,
    previewMedia: false,
    previewUrls: false,
    undelivered: false,
  };
}

describe("MessageContent", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockFetchUrlPreview.mockReset();
    mockOpenSecuritySetup.mockReset();
    clearTextMessageLinkPreviewCache();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useClientStore.setState({
      activeClientId: "client-1",
      myProfile: {
        user_id: "@me:example.org",
        device_id: "DEVICE",
        display_name: "Me",
        avatar_url: null,
        profile_status: null,
        profile_bio: null,
        username_style: null,
        username_style_state: "absent",
        banner_url: null,
        member_card_background: null,
        member_card_background_state: "absent",
      },
    });
    useRtcCallStore.setState({
      call: null,
      locallyDeclinedNotificationEventIds: new Set(),
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    useClientStore.setState({ myProfile: null, activeClientId: null });
    useRtcCallStore.setState({
      call: null,
      locallyDeclinedNotificationEventIds: new Set(),
    });
    clearTextMessageLinkPreviewCache();
    container.remove();
  });

  async function renderMessage(
    event: TimelineEventData,
    overrides: Partial<ReturnType<typeof messageContentProps>> = {},
  ): Promise<void> {
    await act(async () => {
      root.render(createElement(
        UserInfoPopoverProvider,
        null,
        createElement(MessageContent, {
          ...messageContentProps(event),
          ...overrides,
        }),
      ));
    });
  }

  function encryptedEvent(cause: Extract<TimelineEventData["content"], { type: "Encrypted" }>["cause"]): TimelineEventData {
    return {
      ...rtcNotificationEvent("@alice:example.org", { type: "RtcNotification", call_intent: null, declined_by_user_ids: [] }),
      content: { type: "Encrypted", reason: "synthetic SDK debug text", cause },
    };
  }

  it.each(["own_device_unverified", "withheld_for_unverified_device"] as const)(
    "opens fresh shared setup for %s and retains the focus target", async (cause) => {
      await renderMessage(encryptedEvent(cause));
      const button = container.querySelector("button");
      expect(button?.textContent).toBe("Review device setup");
      const descriptionId = button?.getAttribute("aria-describedby");
      expect(document.getElementById(descriptionId ?? "")?.textContent).toBeTruthy();
      await act(async () => { button!.click(); });
      expect(mockOpenSecuritySetup).toHaveBeenCalledExactlyOnceWith("client-1", "overview", false, button);
    },
  );

  it.each([
    "sender_device_unsigned", "sender_device_unknown", "sender_identity_changed",
    "withheld_by_sender", "sent_before_we_joined", "history_unavailable", "unknown", undefined,
  ] as const)("offers no setup or trust action for %s", async (cause) => {
    await renderMessage(encryptedEvent(cause));
    expect(container.textContent).toContain("Encrypted message unavailable");
    expect(container.textContent).not.toContain("synthetic SDK debug text");
    expect(container.querySelector("button")).toBeNull();
  });

  it("replaces the encrypted explanation and action when the same item decrypts", async () => {
    const event = encryptedEvent("own_device_unverified");
    await renderMessage(event);
    await renderMessage({ ...event, content: { type: "Text", body: "Recovered synthetic message", formatted_body: null, format: null } });
    expect(container.textContent).toContain("Recovered synthetic message");
    expect(container.querySelector("[data-encrypted-message]")).toBeNull();
    expect(mockOpenSecuritySetup).not.toHaveBeenCalled();
  });

  it("renders media captions and their enabled OEmbed previews below the media filename", async () => {
    const previewUrl = "https://youtu.be/UMUG-XcBkes";
    const event: TimelineEventData = {
      timeline_item_id: "timeline:$captioned-image",
      event_or_transaction_id: "$captioned-image",
      remote_event_id: "$captioned-image",
      transaction_id: null,
      is_remote: true,
      local_send_state: null,
      sender_id: "@alice:example.org",
      sender_name: "Alice",
      sender_avatar_url: null,
      timestamp: 1_700_000_000_000,
      content: {
        type: "Image",
        body: "caption body " + previewUrl,
        filename: "photo.png",
        caption: "caption body " + previewUrl,
        formatted_caption: '<strong>caption body</strong> <a href="' + previewUrl + '">video</a>',
        url: "mxc://example/image",
        source_json: null,
        mime_type: "image/png",
        width: null,
        height: null,
        thumbnail_url: null,
        thumbnail_mime_type: null,
        blurhash: null,
        size: 123,
        is_animated: null,
      },
      status: "Synced",
      is_edited: false,
      reactions: [],
      reply_to_event_id: null,
      reply_details: null,
      is_redacted: false,
      mentioned_user_ids: [],
      room_mention: false,
      raw_json: null,
    };

    await renderMessage(event);

    expect(container.querySelector("[data-timeline-media-with-caption]")).not.toBeNull();
    expect(container.textContent).toContain("photo.png");
    expect(container.textContent).toContain("caption body");
    expect(container.querySelector("strong")?.textContent).toBe("caption body");
    expect(mockFetchUrlPreview).not.toHaveBeenCalled();

    mockFetchUrlPreview.mockResolvedValueOnce({
      url: "https://www.youtube.com/watch?v=UMUG-XcBkes",
      title: "Captioned video",
      description: null,
      image_url: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
      site_name: "YouTube",
      author_name: null,
      embed_url: null,
    });
    await renderMessage(event, { previewUrls: true });

    await vi.waitFor(() => {
      expect(container.querySelector("[data-timeline-url-preview='ready']")).not.toBeNull();
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledWith(previewUrl);
  });

  it("distinguishes incoming and outgoing calls, defaults omitted intent to video, and shows active state", async () => {
    await renderMessage(rtcNotificationEvent("@me:example.org", {
      type: "RtcNotification",
      call_intent: "audio",
      declined_by_user_ids: [],
    }));

    expect(container.textContent).toContain("Outgoing voice call");
    expect(container.textContent).not.toContain("Ongoing");
    expect(container.textContent).not.toContain("In call");

    await renderMessage(rtcNotificationEvent("@me:example.org", {
      type: "RtcNotification",
      call_intent: null,
      declined_by_user_ids: [],
    }));

    expect(container.textContent).toContain("Outgoing video call");

    await renderMessage(rtcNotificationEvent("@alice:example.org", {
      type: "RtcNotification",
      call_intent: "video",
      declined_by_user_ids: [],
    }));

    expect(container.textContent).toContain("Incoming video call");

    await renderMessage(rtcNotificationEvent("@alice:example.org", {
      type: "RtcNotification",
      call_intent: null,
      declined_by_user_ids: [],
      active_call: {
        active_member_count: 1,
        call_intent: "audio",
        is_joined: false,
        call_started_ts: 1_700_000_000_000,
      },
    }));

    expect(container.textContent).toContain("Incoming voice call");
    expect(container.textContent).toContain("Ongoing");

    await renderMessage(rtcNotificationEvent("@alice:example.org", {
      type: "RtcNotification",
      call_intent: "audio",
      declined_by_user_ids: [],
      active_call: {
        active_member_count: 2,
        call_intent: "audio",
        is_joined: true,
        call_started_ts: 1_700_000_000_000,
      },
    }));

    expect(container.textContent).toContain("Incoming voice call");
    expect(container.textContent).toContain("In call");
  });

  it("distinguishes ended calls from declined calls", async () => {
    await renderMessage(rtcNotificationEvent("@me:example.org", {
      type: "RtcNotification",
      call_intent: null,
      declined_by_user_ids: ["@me:example.org"],
    }));

    expect(container.textContent).toContain("Call ended");

    await renderMessage(rtcNotificationEvent("@alice:example.org", {
      type: "RtcNotification",
      call_intent: null,
      declined_by_user_ids: ["@alice:example.org"],
    }));

    expect(container.textContent).toContain("Call ended");

    await renderMessage(rtcNotificationEvent("@alice:example.org", {
      type: "RtcNotification",
      call_intent: null,
      declined_by_user_ids: ["@me:example.org"],
    }));

    expect(container.textContent).toContain("You declined the call");

    await renderMessage(rtcNotificationEvent("@me:example.org", {
      type: "RtcNotification",
      call_intent: null,
      declined_by_user_ids: ["@alice:example.org"],
    }));

    expect(container.textContent).toContain("They declined the call");
  });

  it("renders a locally declined incoming call before the server aggregation arrives", async () => {
    useRtcCallStore.setState({
      locallyDeclinedNotificationEventIds: new Set(["$call:example.org"]),
    });

    await renderMessage(rtcNotificationEvent("@alice:example.org", {
      type: "RtcNotification",
      call_intent: null,
      declined_by_user_ids: [],
    }));

    expect(container.textContent).toContain("You declined the call");
  });

});
