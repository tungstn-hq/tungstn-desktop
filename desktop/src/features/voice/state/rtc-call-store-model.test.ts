import { describe, expect, it } from "vitest";
import {
  addLocallyDeclinedNotificationId,
  isSameIncomingNotification,
  isVoiceJoinActive,
  shouldIgnoreIncomingNotification,
} from "./rtc-call-store-model";

describe("rtc-call-store-model", () => {
  it("treats loading and joined voice states as active", () => {
    expect(isVoiceJoinActive({ status: "loading" })).toBe(true);
    expect(isVoiceJoinActive({ status: "success" })).toBe(true);
    expect(isVoiceJoinActive({ status: "uninitialized" })).toBe(false);
    expect(isVoiceJoinActive({ status: "error" })).toBe(false);
  });

  it("matches repeated incoming notifications for the same room", () => {
    expect(isSameIncomingNotification({
      roomId: "!room:example.com",
      notificationEventId: "$event",
    }, "!room:example.com", "$event")).toBe(true);
    expect(isSameIncomingNotification({
      roomId: "!room:example.com",
      notificationEventId: "$event",
    }, "!other:example.com", "$event")).toBe(false);
  });

  it("prefers rtc notifications over legacy call notify events for the same room", () => {
    expect(shouldIgnoreIncomingNotification({
      roomId: "!room:example.com",
      notificationEventId: "$rtc",
      notificationKind: "rtc",
    }, "!room:example.com", "$legacy", "legacy")).toBe(true);
    expect(shouldIgnoreIncomingNotification({
      roomId: "!room:example.com",
      notificationEventId: "$legacy",
      notificationKind: "legacy",
    }, "!room:example.com", "$rtc", "rtc")).toBe(false);
  });

  it("keeps the declined notification set bounded", () => {
    const next = addLocallyDeclinedNotificationId(
      new Set(["$old", "$middle"]),
      "$new",
      2,
    );

    expect(Array.from(next)).toEqual(["$middle", "$new"]);
  });
});
