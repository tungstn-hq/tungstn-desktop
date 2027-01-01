// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceSummary } from "@/core/types";
import type { SpaceSettingsContext } from "../../context/space-settings-context";
import { spaceSettingsTabs } from "../../registry";
import { SpaceRolesSettingsTab } from "../roles/space-roles-settings-tab";
import { SpaceEmoticonsSettingsTab } from "./space-emoticons-settings-tab";

const roomSettingsMocks = vi.hoisted(() => ({
  roomEmoticonsSettingsProps: null as { room: { client_id: string; room_id: string }; scope?: string } | null,
  powerLevelSettingsProps: null as { eventOptions?: readonly string[] } | null,
}));

vi.mock("@/features/room-settings", () => ({
  RoomEmoticonsSettings: (props: { room: { client_id: string; room_id: string }; scope?: string }) => {
    roomSettingsMocks.roomEmoticonsSettingsProps = props;
    return <div data-testid="room-emoticons-settings" data-scope={props.scope} />;
  },
  PowerLevelSettings: (props: { eventOptions?: readonly string[] }) => {
    roomSettingsMocks.powerLevelSettingsProps = props;
    return <div data-testid="power-level-settings" />;
  },
}));

function makeSpaceContext(): SpaceSettingsContext {
  const space: SpaceSummary = {
    client_id: "client-1",
    space_id: "!space:example.org",
    display_name: "Community Space",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    membership: "Joined",
  };
  return {
    close: () => undefined,
    isLoadingKnockRequests: false,
    isLoadingSettings: false,
    knockRequests: null,
    knockRequestsError: null,
    reloadKnockRequests: async () => undefined,
    reloadRooms: async () => undefined,
    reloadSettings: async () => undefined,
    reloadSpaces: async () => undefined,
    settings: null,
    settingsError: null,
    space,
  };
}

describe("SpaceEmoticonsSettingsTab and space emoticon registration", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    roomSettingsMocks.roomEmoticonsSettingsProps = null;
    roomSettingsMocks.powerLevelSettingsProps = null;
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

  it("renders RoomEmoticonsSettings scoped to the space ID", async () => {
    await act(async () => {
      root.render(<SpaceEmoticonsSettingsTab {...makeSpaceContext()} />);
    });

    expect(roomSettingsMocks.roomEmoticonsSettingsProps).toEqual({
      room: {
        client_id: "client-1",
        room_id: "!space:example.org",
      },
      scope: "space",
    });
  });

  it("registers the emoticons tab right after soundboard in spaceSettingsTabs", () => {
    const soundboard = spaceSettingsTabs.find((tab) => tab.id === "soundboard");
    const emoticons = spaceSettingsTabs.find((tab) => tab.id === "emoticons");
    expect(emoticons).toBeDefined();
    expect(emoticons?.order).toBe(36);
    expect(soundboard).toBeDefined();
    expect(emoticons!.order).toBeGreaterThan(soundboard!.order);
    expect(emoticons?.labelKey).toBe("spaceSettings.tabs.emoticons");
  });

  it("exposes m.room.image_pack in SpaceRolesSettingsTab eventOptions", async () => {
    await act(async () => {
      root.render(<SpaceRolesSettingsTab />);
    });

    expect(roomSettingsMocks.powerLevelSettingsProps?.eventOptions).toContain("m.room.image_pack");
  });
});
