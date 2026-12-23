// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomSoundboardState, SpaceSummary } from "@/core/types";
import { soundboardRoomStateKey, useSoundboardStore } from "@/features/soundboard";
import type { SpaceSettingsContext } from "../../context/space-settings-context";
import { SpaceSoundboardSettingsTab } from "./space-soundboard-settings-tab";

const CLIENT_ID = "client-1";
const SPACE_ID = "!space:example.org";

function makeSpaceContext(): SpaceSettingsContext {
  const space: SpaceSummary = {
    client_id: CLIENT_ID,
    space_id: SPACE_ID,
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

describe("SpaceSoundboardSettingsTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useSoundboardStore.getState().reset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    useSoundboardStore.getState().reset();
  });

  it("wraps SoundboardPackManager in a SettingsPanel with heading and description", async () => {
    const spaceState: RoomSoundboardState = {
      room_id: SPACE_ID,
      is_encrypted_room: false,
      can_edit: true,
      can_edit_policy: false,
      policy: {
        enabled: true,
        allow_external_sounds: true,
        play_power_level: 0,
        version: 1,
      },
      packs: [
        {
          room_id: SPACE_ID,
          pack_key: "space-pack",
          display_name: "Space Alerts",
          attribution: null,
          avatar_url: null,
          can_edit: true,
          raw_content_bytes: 128,
          scope: "room",
          sounds: [],
        },
      ],
      parent_space_packs: [],
    };
    const loadRoomSoundboardState = vi.fn().mockResolvedValue(spaceState);
    const loadAccountSoundboardState = vi.fn().mockResolvedValue({
      vault_status: "not_created",
      default_vault_room_id: null,
      vault_room_ids: [],
      missing_vault_room_ids: [],
      personal_packs: [],
      subscribed_packs: [],
      subscribed_refs: [],
      preferences: { favorites: [], room_entrances: {}, version: 1 },
    });

    useSoundboardStore.setState({
      roomStateByKey: {
        [soundboardRoomStateKey(CLIENT_ID, SPACE_ID)]: spaceState,
      },
      loadRoomSoundboardState,
      loadAccountSoundboardState,
    });

    await act(async () => {
      root.render(<SpaceSoundboardSettingsTab {...makeSpaceContext()} />);
    });

    const heading = container.querySelector<HTMLElement>("[data-settings-subheading]");
    expect(heading?.textContent?.trim()).toBe("Space Soundboard Packs");
    expect(container.textContent).toContain(
      "Soundboard packs stored in this Space are automatically inherited by all voice rooms inside it.",
    );
    expect(container.textContent).toContain("Space Alerts");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("surfaces loadRoomSoundboardState failure in a borderless destructive alert banner", async () => {
    const loadRoomSoundboardState = vi
      .fn()
      .mockRejectedValue(new Error("Failed to load space packs"));
    const loadAccountSoundboardState = vi
      .fn()
      .mockRejectedValue(new Error("Account load failed"));

    useSoundboardStore.setState({
      loadRoomSoundboardState,
      loadAccountSoundboardState,
    });

    await act(async () => {
      root.render(<SpaceSoundboardSettingsTab {...makeSpaceContext()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const alert = container.querySelector<HTMLElement>('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain("Failed to load space packs");
    expect(alert?.className).toContain("bg-destructive/10");
    expect(alert?.className).toContain("text-destructive");
    expect(alert?.className).not.toContain("border ");
  });
});
