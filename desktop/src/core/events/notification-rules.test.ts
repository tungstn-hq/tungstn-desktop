import { describe, expect, it } from "vitest";
import type { NotificationDeliveryItem } from "@/core/types";
import {
  getNotificationAudioKind,
  shouldPlayNotificationSound,
  shouldShowDesktopNotification,
} from "@/core/events/notification-rules";

const basePayload: NotificationDeliveryItem = {
  client_id: "client-1",
  id: "$event",
  room_id: "!room:example.com",
  sender_id: "@alice:example.com",
  sender_name: "Alice",
  room_name: "General",
  body: "hello",
  sender_avatar_url: null,
  room_avatar_url: null,
  mentions_user: false,
  is_direct: false,
  is_noisy: false,
  is_call: false,
  timestamp: Date.now(),
};

describe("shouldShowDesktopNotification", () => {
  it("suppresses notifications when disabled, muted, unfocused gating fails, or permission is denied", () => {
    expect(
      shouldShowDesktopNotification(basePayload, {
        enabled: false,
        level: "all",
        isActiveRoom: false,
        isWindowFocused: false,
        permission: "granted",
      }),
    ).toBe(false);

    expect(
      shouldShowDesktopNotification(basePayload, {
        enabled: true,
        level: "mute",
        isActiveRoom: false,
        isWindowFocused: false,
        permission: "granted",
      }),
    ).toBe(false);

    expect(
      shouldShowDesktopNotification(basePayload, {
        enabled: true,
        level: "all",
        isActiveRoom: true,
        isWindowFocused: true,
        permission: "granted",
      }),
    ).toBe(false);

    expect(
      shouldShowDesktopNotification(basePayload, {
        enabled: true,
        level: "all",
        isActiveRoom: false,
        isWindowFocused: false,
        permission: "denied",
      }),
    ).toBe(false);
  });

  it("shows every qualifying message for the all level", () => {
    expect(
      shouldShowDesktopNotification(basePayload, {
        enabled: true,
        level: "all",
        isActiveRoom: false,
        isWindowFocused: false,
        permission: "granted",
      }),
    ).toBe(true);
  });

  it("limits mentions mode to direct messages and actual mentions", () => {
    expect(
      shouldShowDesktopNotification(basePayload, {
        enabled: true,
        level: "mentions",
        isActiveRoom: false,
        isWindowFocused: false,
        permission: "granted",
      }),
    ).toBe(false);

    expect(
      shouldShowDesktopNotification(
        { ...basePayload, mentions_user: true },
        {
          enabled: true,
          level: "mentions",
          isActiveRoom: false,
          isWindowFocused: false,
          permission: "granted",
        },
      ),
    ).toBe(true);

    expect(
      shouldShowDesktopNotification({ ...basePayload, is_direct: true }, {
        enabled: true,
        level: "mentions",
        isActiveRoom: false,
        isWindowFocused: false,
        permission: "granted",
      }),
    ).toBe(true);
  });
});

describe("shouldPlayNotificationSound", () => {
  it("suppresses audio when globally disabled, muted, focused-only gating fails, or presence suppression is active", () => {
    expect(
      shouldPlayNotificationSound(basePayload, {
        enabled: false,
        onlyWhenUnfocused: false,
        level: "all",
        isWindowFocused: false,
        suppressedByPresence: false,
      }),
    ).toBe(false);

    expect(
      shouldPlayNotificationSound(basePayload, {
        enabled: true,
        onlyWhenUnfocused: true,
        level: "all",
        isWindowFocused: true,
        suppressedByPresence: false,
      }),
    ).toBe(false);

    expect(
      shouldPlayNotificationSound(basePayload, {
        enabled: true,
        onlyWhenUnfocused: false,
        level: "mute",
        isWindowFocused: false,
        suppressedByPresence: false,
      }),
    ).toBe(false);

    expect(
      shouldPlayNotificationSound(basePayload, {
        enabled: true,
        onlyWhenUnfocused: false,
        level: "all",
        isWindowFocused: false,
        suppressedByPresence: true,
      }),
    ).toBe(false);
  });

  it("uses the same message gating as desktop notifications without permission checks", () => {
    expect(
      shouldPlayNotificationSound(basePayload, {
        enabled: true,
        onlyWhenUnfocused: false,
        level: "all",
        isWindowFocused: false,
        suppressedByPresence: false,
      }),
    ).toBe(true);

    expect(
      shouldPlayNotificationSound(basePayload, {
        enabled: true,
        onlyWhenUnfocused: false,
        level: "all",
        isWindowFocused: true,
        suppressedByPresence: false,
      }),
    ).toBe(true);
  });

  it("limits mentions mode to DMs and actual mentions", () => {
    expect(
      shouldPlayNotificationSound(basePayload, {
        enabled: true,
        onlyWhenUnfocused: false,
        level: "mentions",
        isWindowFocused: false,
        suppressedByPresence: false,
      }),
    ).toBe(false);

    expect(
      shouldPlayNotificationSound(
        { ...basePayload, mentions_user: true },
        {
          enabled: true,
          onlyWhenUnfocused: false,
          level: "mentions",
          isWindowFocused: false,
          suppressedByPresence: false,
        },
      ),
    ).toBe(true);

    expect(
      shouldPlayNotificationSound({ ...basePayload, is_direct: true }, {
        enabled: true,
        onlyWhenUnfocused: false,
        level: "mentions",
        isWindowFocused: false,
        suppressedByPresence: false,
      }),
    ).toBe(true);
  });

  it("never routes call notification payloads through message sound playback", () => {
    expect(
      shouldPlayNotificationSound(
        { ...basePayload, is_call: true },
        {
          enabled: true,
          onlyWhenUnfocused: false,
          level: "all",
          isWindowFocused: false,
          suppressedByPresence: false,
        },
      ),
    ).toBe(false);
  });
});

describe("getNotificationAudioKind", () => {
  it("uses mention sounds only for actual mentions", () => {
    expect(getNotificationAudioKind(basePayload)).toBe("message");
    expect(getNotificationAudioKind({ ...basePayload, mentions_user: true })).toBe("mention");
    expect(getNotificationAudioKind({ ...basePayload, is_direct: true })).toBe("message");
    expect(getNotificationAudioKind({ ...basePayload, is_direct: true, mentions_user: true })).toBe("mention");
  });
});
