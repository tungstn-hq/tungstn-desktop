import { describe, expect, it } from "vitest";
import { t } from "i18next";
import {
  formatNotificationCount,
  pushRuleLabel,
  roomNotificationModeDescription,
  roomNotificationModeLabel,
} from "./room-notification-settings";

describe("room notification settings model", () => {
  it("labels explicit and default room notification modes", () => {
    expect(roomNotificationModeLabel(t, "Default")).toBe("Default");
    expect(roomNotificationModeLabel(t, "Notify")).toBe("All messages");
    expect(roomNotificationModeLabel(t, "MentionsOnly")).toBe("Mentions and keywords");
    expect(roomNotificationModeLabel(t, "DontNotify")).toBe("Mute");
  });

  it("labels effective push rules", () => {
    expect(pushRuleLabel(t, "Notify")).toBe("All messages");
    expect(pushRuleLabel(t, "MentionsOnly")).toBe("Mentions and keywords");
    expect(pushRuleLabel(t, "DontNotify")).toBe("Muted");
  });

  it("describes how Default inherits the account rule for the room type", () => {
    expect(roomNotificationModeDescription(t, "Default")).toContain("account’s notification rule for this room type");
  });

  it("formats notification counts", () => {
    expect(formatNotificationCount(1234)).toBe("1,234");
  });
});
