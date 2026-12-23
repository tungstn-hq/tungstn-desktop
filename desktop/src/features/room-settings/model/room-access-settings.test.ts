import { describe, expect, it } from "vitest";
import {
  canEditRoomHistoryVisibility,
  canEditRoomJoinRule,
  roomHistoryVisibilityLabel,
  roomJoinRuleLabel,
} from "./room-access-settings";

describe("room access settings model", () => {
  it("labels room join rules", () => {
    expect(roomJoinRuleLabel("Public")).toBe("Public");
    expect(roomJoinRuleLabel("Invite")).toBe("Invite only");
    expect(roomJoinRuleLabel("KnockRestricted")).toBe("Knock restricted");
    expect(roomJoinRuleLabel("Unknown")).toBe("Unknown");
  });

  it("marks unsupported join rules as read-only", () => {
    expect(canEditRoomJoinRule("Public")).toBe(true);
    expect(canEditRoomJoinRule("Invite")).toBe(true);
    expect(canEditRoomJoinRule("Restricted")).toBe(false);
    expect(canEditRoomJoinRule("KnockRestricted")).toBe(false);
    expect(canEditRoomJoinRule("Custom")).toBe(false);
    expect(canEditRoomJoinRule("Unknown")).toBe(false);
  });

  it("marks custom history visibility as read-only", () => {
    expect(roomHistoryVisibilityLabel("WorldReadable")).toBe("World readable");
    expect(canEditRoomHistoryVisibility("Shared")).toBe(true);
    expect(canEditRoomHistoryVisibility("Custom")).toBe(false);
  });
});

