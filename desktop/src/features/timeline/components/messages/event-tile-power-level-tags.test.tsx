// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readablePaint } from "@/features/profile";
import type { ResolvedTag } from "@/features/room-members";
import {
  cleanupEventTileFixture,
  createEventTileFixture,
  renderEventTile,
  sharedProps,
  textEvent,
  type EventTileFixture,
} from "./event-tile-test-harness";

const viewerPolicyState = vi.hoisted(() => ({
  show: true,
  colorNamesByRole: true,
  animate: false,
  reduced: false,
  forced: false,
  active: true,
  linearGradients: true,
  backgrounds: {
    footer: ["#FFFFFF"],
    timeline: ["#FFFFFF"],
    "timeline-mention": ["#FFFFFF"],
    "timeline-highlight": ["#FFFFFF"],
    member: ["#FFFFFF"],
    compact: ["#FFFFFF"],
    reply: ["#FFFFFF"],
    "reply-mention": ["#FFFFFF"],
    "reply-highlight": ["#FFFFFF"],
    popover: ["#FFFFFF"],
  },
}));

vi.mock("@/features/profile/viewer-policy", () => ({
  useUsernameViewerPolicy: () => viewerPolicyState,
}));

vi.mock("@/features/profile/name-visibility", () => ({
  useNameVisibility: (enabled: boolean) => ({
    ref: { current: null },
    visible: true,
    animated: enabled,
  }),
}));

describe("EventTile power-level tags", () => {
  let fixture: EventTileFixture;

  const helperTag: ResolvedTag = {
    key: "level:25",
    level: 25,
    name: "Helper",
    color: "#ffff00",
    icon: { kind: "emoji", value: "🛠️" },
    builtInIcon: "user",
    isCreator: false,
    isFallback: false,
  };

  beforeEach(() => {
    fixture = createEventTileFixture();
    viewerPolicyState.colorNamesByRole = true;
    viewerPolicyState.show = true;
    viewerPolicyState.backgrounds.timeline = ["#FFFFFF"];
  });

  afterEach(async () => {
    await cleanupEventTileFixture(fixture);
  });

  it("colors tagged sender names with 4.5:1 contrast and shows the 16px tag icon in message headers only", async () => {
    const tagByUserId = new Map<string, ResolvedTag>([
      ["@alice:example.com", helperTag],
    ]);
    const event = textEvent({
      id: "$tagged",
      senderId: "@alice:example.com",
      senderName: "Alice",
      replyToEventId: "$replied",
    });

    await act(async () => {
      renderEventTile(fixture.root, {
        event,
        repliedToEvent: textEvent({
          id: "$replied",
          senderId: "@alice:example.com",
          senderName: "Alice",
          body: "Earlier message",
        }),
        sharedProps: sharedProps({ tagByUserId, isDirectRoom: false }),
      });
    });

    const senderButton = fixture.container.querySelector<HTMLButtonElement>(".mx_SenderProfile");
    const styledName = senderButton?.querySelector<HTMLSpanElement>("span");
    const appliedColor = styledName?.style.getPropertyValue("--tungstn-username-color");
    expect(appliedColor).toBeTruthy();
    expect(appliedColor).not.toBe("#FFFF00");
    expect(readablePaint([appliedColor!], ["#FFFFFF"])).toBe(true);

    // Header shows the 16px tag icon once; compact reply preview skips it.
    const icons = fixture.container.querySelectorAll("[data-slot='power-level-tag-icon']");
    expect(icons).toHaveLength(1);
    expect(icons[0]?.textContent).toBe("🛠️");
  });

  it("omits role name color when the Color names by role preference is off", async () => {
    viewerPolicyState.colorNamesByRole = false;
    const tagByUserId = new Map<string, ResolvedTag>([
      ["@alice:example.com", helperTag],
    ]);

    await act(async () => {
      renderEventTile(fixture.root, {
        event: textEvent({ id: "$pref-off", senderId: "@alice:example.com", senderName: "Alice" }),
        sharedProps: sharedProps({ tagByUserId, isDirectRoom: false }),
      });
    });

    const senderButton = fixture.container.querySelector<HTMLButtonElement>(".mx_SenderProfile");
    const styledName = senderButton?.querySelector<HTMLSpanElement>("span");
    expect(styledName?.style.getPropertyValue("--tungstn-username-color")).toBe("");
  });

  it("skips role color and icon in direct messages and for untagged senders", async () => {
    const tagByUserId = new Map<string, ResolvedTag>([
      ["@alice:example.com", helperTag],
    ]);

    await act(async () => {
      renderEventTile(fixture.root, {
        event: textEvent({ id: "$dm-msg", senderId: "@alice:example.com", senderName: "Alice" }),
        sharedProps: sharedProps({ tagByUserId, isDirectRoom: true }),
      });
    });

    const dmSender = fixture.container.querySelector<HTMLButtonElement>(".mx_SenderProfile span");
    expect(dmSender?.style.getPropertyValue("--tungstn-username-color")).toBe("");
    expect(fixture.container.querySelector("[data-slot='power-level-tag-icon']")).toBeNull();

    await act(async () => {
      renderEventTile(fixture.root, {
        event: textEvent({ id: "$untagged", senderId: "@bob:example.com", senderName: "Bob" }),
        sharedProps: sharedProps({ tagByUserId, isDirectRoom: false }),
      });
    });

    const untaggedSender = fixture.container.querySelector<HTMLButtonElement>(".mx_SenderProfile span");
    expect(untaggedSender?.style.getPropertyValue("--tungstn-username-color")).toBe("");
    expect(fixture.container.querySelector("[data-slot='power-level-tag-icon']")).toBeNull();
  });
});
