import { beforeEach, describe, expect, it } from "vitest";
import {
  beginRoomSwitch,
  currentRoomSwitchIdentity,
  resetRoomSwitchPerformanceForTests,
} from "./room-switch-performance";

describe("room switch performance identity", () => {
  beforeEach(() => resetRoomSwitchPerformanceForTests());

  it("assigns a monotonically increasing generation to every destination intent", () => {
    expect(beginRoomSwitch("!a:example.org")).toEqual({
      generation: 1,
      roomId: "!a:example.org",
    });
    expect(beginRoomSwitch("!b:example.org")).toEqual({
      generation: 2,
      roomId: "!b:example.org",
    });
  });

  it("can describe a pending destination without changing the canonical generation", () => {
    beginRoomSwitch("!a:example.org");
    expect(currentRoomSwitchIdentity("!b:example.org")).toEqual({
      generation: 1,
      roomId: "!b:example.org",
    });
    expect(currentRoomSwitchIdentity()).toEqual({
      generation: 1,
      roomId: "!a:example.org",
    });
  });
});
