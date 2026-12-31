import { describe, expect, it } from "vitest";
import type { RoomPowerLevelDefaults } from "@/core/types";
import {
  buildRoomPowerLevelDefaultsPatch,
  commonRoomPowerLevelEvents,
  defaultsToDraft,
  hasInvalidPowerLevelDraft,
  parsePowerLevelDraft,
  powerLevelRoleLabel,
} from "./room-power-levels";

describe("room power levels model", () => {
  it("labels familiar Matrix role thresholds", () => {
    expect(powerLevelRoleLabel(100)).toBe("Administrator");
    expect(powerLevelRoleLabel(50)).toBe("Moderator");
    expect(powerLevelRoleLabel(0)).toBe("Member");
    expect(powerLevelRoleLabel(75)).toBe("Power 75");
    expect(powerLevelRoleLabel(101)).toBe("Power 101");
    expect(powerLevelRoleLabel(25)).toBe("Power 25");
  });

  it("parses integer draft values only", () => {
    expect(parsePowerLevelDraft("50")).toBe(50);
    expect(parsePowerLevelDraft("-1")).toBe(-1);
    expect(parsePowerLevelDraft("1.5")).toBeNull();
    expect(parsePowerLevelDraft("")).toBeNull();
  });

  it("builds sparse defaults patches with null for unchanged fields", () => {
    const draft = defaultsToDraft(defaults);
    draft.invite = "25";

    expect(buildRoomPowerLevelDefaultsPatch(defaults, draft)).toEqual({
      ban: null,
      events_default: null,
      invite: 25,
      kick: null,
      notifications_room: null,
      redact: null,
      state_default: null,
      users_default: null,
    });
  });

  it("returns null when no defaults changed", () => {
    expect(buildRoomPowerLevelDefaultsPatch(defaults, defaultsToDraft(defaults))).toBeNull();
  });

  it("detects invalid default drafts", () => {
    const draft = defaultsToDraft(defaults);
    draft.kick = "abc";

    expect(hasInvalidPowerLevelDraft(draft)).toBe(true);
  });

  it("includes m.room.image_pack in common room power level events", () => {
    expect(commonRoomPowerLevelEvents).toContain("m.room.image_pack");
  });

  it("includes org.matrix.msc3401.call.member in common room power level events", () => {
    expect(commonRoomPowerLevelEvents).toContain("org.matrix.msc3401.call.member");
  });
});

const defaults: RoomPowerLevelDefaults = {
  ban: 50,
  events_default: 0,
  invite: 0,
  kick: 50,
  notifications_room: 50,
  redact: 50,
  state_default: 50,
  users_default: 0,
};
