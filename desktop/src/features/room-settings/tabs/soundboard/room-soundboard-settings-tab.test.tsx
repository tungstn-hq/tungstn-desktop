// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RoomType,
  type RoomSoundboardState,
  type RoomSummary,
} from "@/core/types";
import { soundboardRoomStateKey, useSoundboardStore } from "@/features/soundboard";
import type { RoomSettingsContext } from "../../context/room-settings-context";
import { RoomSoundboardSettingsTab } from "./room-soundboard-settings-tab";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const CLIENT_ID = "client-1";
const ROOM_ID = "!room:example.org";

function makeRoomSettingsContext(): RoomSettingsContext {
  const room: RoomSummary = {
    client_id: CLIENT_ID,
    room_id: ROOM_ID,
    display_name: "Voice Room",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "11",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    room_type: RoomType.VoipRoom,
    membership: "Joined",
    is_encrypted: true,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 3,
  };
  return {
    capabilities: { roomVersions: null },
    bridgeState: null,
    bridgeStateError: null,
    close: () => undefined,
    isLoadingBridgeState: false,
    isLoadingKnockRequests: false,
    isLoadingPollHistoryState: false,
    knockRequests: null,
    knockRequestsError: null,
    openGlobalNotificationSettings: () => undefined,
    permissions: null,
    pollHistoryState: null,
    pollHistoryStateError: null,
    preferences: { developerMode: false },
    reloadBridgeState: async () => undefined,
    reloadKnockRequests: async () => undefined,
    reloadPermissions: async () => undefined,
    reloadPollHistoryState: async () => undefined,
    reloadRoom: async () => undefined,
    reloadSpaces: async () => undefined,
    room,
  };
}

describe("RoomSoundboardSettingsTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useSoundboardStore.getState().reset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    useSoundboardStore.getState().reset();
  });

  it("renders room moderation policy controls read-only when can_edit_policy is false and saves when true", async () => {
    const baseRoomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: true,
      can_edit: false,
      can_edit_policy: false,
      policy: {
        enabled: true,
        allow_external_sounds: false,
        play_power_level: 25,
        version: 1,
      },
      packs: [],
      parent_space_packs: [],
    };
    const loadRoomSoundboardState = vi.fn().mockResolvedValue(baseRoomState);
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
    const setRoomPolicy = vi.fn().mockResolvedValue(baseRoomState.policy);

    useSoundboardStore.setState({
      roomStateByKey: {
        [soundboardRoomStateKey(CLIENT_ID, ROOM_ID)]: baseRoomState,
      },
      loadRoomSoundboardState,
      loadAccountSoundboardState,
      setRoomPolicy,
    });

    await act(async () => {
      root.render(<RoomSoundboardSettingsTab {...makeRoomSettingsContext()} />);
    });

    const policyCard = container.querySelector(
      '[data-slot="room-soundboard-policy-card"]',
    );
    expect(policyCard).not.toBeNull();
    expect(policyCard?.textContent).not.toContain("Save Policy");
    const inputs = Array.from(policyCard?.querySelectorAll("input") ?? []);
    expect(inputs).toHaveLength(1);
    for (const input of inputs) {
      expect(input.disabled).toBe(true);
    }

    const editableRoomState: RoomSoundboardState = {
      ...baseRoomState,
      can_edit_policy: true,
    };
    loadRoomSoundboardState.mockResolvedValue(editableRoomState);
    await act(async () => {
      useSoundboardStore.setState({
        roomStateByKey: {
          [soundboardRoomStateKey(CLIENT_ID, ROOM_ID)]: editableRoomState,
        },
      });
    });

    const saveBtn = Array.from(
      policyCard?.querySelectorAll("button") ?? [],
    ).find((b) => b.textContent?.includes("Save Policy"));
    const cancelBtn = Array.from(
      policyCard?.querySelectorAll("button") ?? [],
    ).find((b) => b.textContent?.includes("Cancel"));
    expect(saveBtn).toBeDefined();
    expect(cancelBtn).toBeDefined();
    expect(saveBtn?.disabled).toBe(true);
    expect(cancelBtn?.disabled).toBe(true);

    const powerLevelInput = policyCard?.querySelector<HTMLInputElement>(
      'input[type="number"]',
    );
    expect(powerLevelInput).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;

    await act(async () => {
      setter?.call(powerLevelInput, "50");
      powerLevelInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(saveBtn?.disabled).toBe(false);
    expect(cancelBtn?.disabled).toBe(false);

    await act(async () => {
      cancelBtn?.click();
    });
    expect(powerLevelInput?.value).toBe("25");
    expect(saveBtn?.disabled).toBe(true);
    expect(cancelBtn?.disabled).toBe(true);

    const updatedPolicy = {
      ...editableRoomState.policy,
      play_power_level: 50,
    };
    setRoomPolicy.mockResolvedValue(updatedPolicy);
    await act(async () => {
      setter?.call(powerLevelInput, "50");
      powerLevelInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      saveBtn?.click();
    });
    expect(setRoomPolicy).toHaveBeenCalledWith(
      CLIENT_ID,
      ROOM_ID,
      updatedPolicy,
    );
  });

  it("preserves unsaved policyDraft and avoids redundant room reloads when subscribing to a pack", async () => {
    const initialRoomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: true,
      can_edit: true,
      can_edit_policy: true,
      policy: {
        enabled: true,
        allow_external_sounds: true,
        play_power_level: 0,
        version: 1,
      },
      packs: [
        {
          room_id: ROOM_ID,
          pack_key: "default",
          display_name: "Room Pack",
          attribution: null,
          avatar_url: null,
          can_edit: true,
          raw_content_bytes: 256,
          scope: "room",
          sounds: [],
        },
      ],
      parent_space_packs: [],
    };
    const initialAccountState = {
      vault_status: "ready" as const,
      default_vault_room_id: "!vault:example.org",
      vault_room_ids: ["!vault:example.org"],
      missing_vault_room_ids: [],
      personal_packs: [],
      subscribed_packs: [],
      subscribed_refs: [],
      preferences: { favorites: [], room_entrances: {}, version: 1 },
    };

    const loadRoomSoundboardState = vi.fn().mockResolvedValue(initialRoomState);
    const loadAccountSoundboardState = vi
      .fn()
      .mockResolvedValue(initialAccountState);
    const subscribePack = vi.fn().mockImplementation(async () => {
      const nextRefs = [{ room_id: ROOM_ID, pack_key: "default" }];
      useSoundboardStore.setState((state) => ({
        accountStateByClient: {
          ...state.accountStateByClient,
          [CLIENT_ID]: {
            ...initialAccountState,
            subscribed_refs: nextRefs,
          },
        },
      }));
      return nextRefs;
    });

    useSoundboardStore.setState({
      roomStateByKey: {
        [soundboardRoomStateKey(CLIENT_ID, ROOM_ID)]: initialRoomState,
      },
      accountStateByClient: {
        [CLIENT_ID]: initialAccountState,
      },
      loadRoomSoundboardState,
      loadAccountSoundboardState,
      subscribePack,
    });

    await act(async () => {
      root.render(<RoomSoundboardSettingsTab {...makeRoomSettingsContext()} />);
    });

    expect(loadRoomSoundboardState).toHaveBeenCalledTimes(1);

    const powerLevelInput = container.querySelector<HTMLInputElement>(
      '[data-slot="room-soundboard-policy-card"] input[type="number"]',
    );
    expect(powerLevelInput).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(powerLevelInput, "50");
      powerLevelInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(powerLevelInput?.value).toBe("50");

    const subscribeBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Subscribe",
    );
    expect(subscribeBtn).toBeDefined();

    await act(async () => {
      subscribeBtn?.click();
      await Promise.resolve();
    });

    expect(subscribePack).toHaveBeenCalledWith(CLIENT_ID, ROOM_ID, "default");
    expect(loadRoomSoundboardState).toHaveBeenCalledTimes(1);
    expect(powerLevelInput?.value).toBe("50");
  });

  it("renders a lock badge for encrypted room clips and disables Subscribe on packs containing encrypted audio", async () => {
    const encryptedRoomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: true,
      can_edit: true,
      can_edit_policy: true,
      policy: {
        enabled: true,
        allow_external_sounds: true,
        play_power_level: 0,
        version: 1,
      },
      packs: [
        {
          room_id: ROOM_ID,
          pack_key: "secret",
          display_name: "Confidential Pack",
          attribution: null,
          avatar_url: null,
          can_edit: true,
          raw_content_bytes: 512,
          scope: "room",
          sounds: [
            {
              shortcode: "whisper",
              body: "Secret Whisper",
              url: "mxc://example.org/whisper",
              emoji: "🤫",
              emoji_url: null,
              volume: 1,
              sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
              duration_ms: 1200,
              size: 4096,
              mimetype: "audio/ogg",
              has_encrypted_file: true,
            },
          ],
        },
      ],
      parent_space_packs: [],
    };
    const accountState = {
      vault_status: "ready" as const,
      default_vault_room_id: "!vault:example.org",
      vault_room_ids: ["!vault:example.org"],
      missing_vault_room_ids: [],
      personal_packs: [],
      subscribed_packs: [],
      subscribed_refs: [],
      preferences: { favorites: [], room_entrances: {}, version: 1 },
    };

    useSoundboardStore.setState({
      roomStateByKey: {
        [soundboardRoomStateKey(CLIENT_ID, ROOM_ID)]: encryptedRoomState,
      },
      accountStateByClient: {
        [CLIENT_ID]: accountState,
      },
      loadRoomSoundboardState: vi.fn().mockResolvedValue(encryptedRoomState),
      loadAccountSoundboardState: vi.fn().mockResolvedValue(accountState),
    });

    await act(async () => {
      root.render(<RoomSoundboardSettingsTab {...makeRoomSettingsContext()} />);
    });

    const lockBadge = container.querySelector('[data-slot="soundboard-encrypted-badge"]');
    expect(lockBadge).not.toBeNull();
    expect(lockBadge?.textContent).toContain("Encrypted");

    const subscribeBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Subscribe",
    );
    expect(subscribeBtn).toBeDefined();
    expect(subscribeBtn?.disabled).toBe(true);
    expect(subscribeBtn?.getAttribute("title")).toContain("restricted to this room");
  });

  it("exposes room entrance sound picker to non-moderators, enforces allow_external_sounds and room-only E2EE, and persists room_entrances", async () => {
    const setPreferences = vi.fn().mockImplementation(async (_clientId, prefs) => {
      useSoundboardStore.setState((state) => {
        const current = state.accountStateByClient[CLIENT_ID];
        if (!current) return state;
        return {
          accountStateByClient: {
            ...state.accountStateByClient,
            [CLIENT_ID]: { ...current, preferences: prefs },
          },
        };
      });
      return prefs;
    });

    const roomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: true,
      can_edit: false,
      can_edit_policy: false,
      policy: {
        enabled: true,
        allow_external_sounds: false,
        play_power_level: 0,
        version: 1,
      },
      packs: [
        {
          room_id: ROOM_ID,
          pack_key: "room_pack",
          display_name: "Room Pack",
          attribution: null,
          avatar_url: null,
          can_edit: false,
          raw_content_bytes: 512,
          scope: "room",
          sounds: [
            {
              shortcode: "own_secret",
              body: "Own Room Secret",
              url: "mxc://example.org/own-secret",
              emoji: "🔒",
              emoji_url: null,
              volume: 1,
              sha256: null,
              duration_ms: 1000,
              size: 4096,
              mimetype: "audio/ogg",
              has_encrypted_file: true,
            },
          ],
        },
      ],
      parent_space_packs: [],
    };
    const accountState = {
      vault_status: "ready" as const,
      default_vault_room_id: "!vault:example.org",
      vault_room_ids: ["!vault:example.org"],
      missing_vault_room_ids: [],
      personal_packs: [
        {
          room_id: "!vault:example.org",
          pack_key: "personal",
          display_name: "Personal",
          attribution: null,
          avatar_url: null,
          can_edit: true,
          raw_content_bytes: 256,
          scope: "personal" as const,
          sounds: [
            {
              shortcode: "external_horn",
              body: "External Horn",
              url: "mxc://example.org/external-horn",
              emoji: "📣",
              emoji_url: null,
              volume: 1,
              sha256: null,
              duration_ms: 800,
              size: 2048,
              mimetype: "audio/ogg",
              has_encrypted_file: false,
            },
          ],
        },
      ],
      subscribed_packs: [
        {
          room_id: "!other-room:example.org",
          pack_key: "other",
          display_name: "Other Room",
          attribution: null,
          avatar_url: null,
          can_edit: false,
          raw_content_bytes: 256,
          scope: "subscribed" as const,
          sounds: [
            {
              shortcode: "foreign_secret",
              body: "Foreign Secret",
              url: "mxc://example.org/foreign-secret",
              emoji: "🤫",
              emoji_url: null,
              volume: 1,
              sha256: null,
              duration_ms: 800,
              size: 2048,
              mimetype: "audio/ogg",
              has_encrypted_file: true,
            },
          ],
        },
      ],
      subscribed_refs: [],
      preferences: {
        favorites: [
          { room_id: "!vault:example.org", pack_key: "personal", shortcode: "external_horn" },
        ],
        default_entrance: {
          room_id: "!vault:example.org",
          pack_key: "personal",
          shortcode: "external_horn",
        },
        room_entrances: {},
        version: 1,
      },
    };

    useSoundboardStore.setState({
      roomStateByKey: {
        [soundboardRoomStateKey(CLIENT_ID, ROOM_ID)]: roomState,
      },
      accountStateByClient: { [CLIENT_ID]: accountState },
      loadRoomSoundboardState: vi.fn().mockResolvedValue(roomState),
      loadAccountSoundboardState: vi.fn().mockResolvedValue(accountState),
      setPreferences,
    });

    await act(async () => {
      root.render(<RoomSoundboardSettingsTab {...makeRoomSettingsContext()} />);
    });

    const entranceCard = container.querySelector(
      '[data-slot="room-soundboard-entrance-card"]',
    );
    expect(entranceCard).not.toBeNull();
    expect(entranceCard?.textContent).toContain("External sounds are disabled");

    const combobox = entranceCard?.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-entrance-combobox"]',
    );
    expect(combobox).not.toBeNull();
    expect(combobox?.disabled).toBe(false);
    expect(combobox?.textContent).toContain("Use Default (External Horn)");

    // Open combobox: allows Own Room Secret, excludes External Horn & Foreign Secret.
    await act(async () => {
      combobox?.click();
    });
    const items = Array.from(
      document.body.querySelectorAll<HTMLElement>("[cmdk-item]"),
    );
    expect(items.some((el) => el.textContent?.includes("Own Room Secret"))).toBe(true);
    expect(items.some((el) => el.textContent?.includes("External Horn") && !el.textContent?.includes("Use Default"))).toBe(false);
    expect(items.some((el) => el.textContent?.includes("Foreign Secret"))).toBe(false);

    const ownSecretOption = items.find((el) =>
      el.textContent?.includes("Own Room Secret"),
    );
    await act(async () => {
      ownSecretOption?.click();
      await Promise.resolve();
    });

    expect(setPreferences).toHaveBeenCalledWith(CLIENT_ID, {
      ...accountState.preferences,
      room_entrances: {
        [ROOM_ID]: {
          room_id: ROOM_ID,
          pack_key: "room_pack",
          shortcode: "own_secret",
        },
      },
    });

    // Clear button resets back to Use Default (deleting room_entrances[ROOM_ID]).
    const clearBtn = entranceCard?.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-entrance-clear-button"]',
    );
    expect(clearBtn).not.toBeNull();
    await act(async () => {
      clearBtn?.click();
      await Promise.resolve();
    });
    expect(setPreferences).toHaveBeenLastCalledWith(CLIENT_ID, {
      ...accountState.preferences,
      room_entrances: {},
    });
  });

  it("disables room entrance picker, surfaces account load errors, and never calls setPreferences when accountState is missing", async () => {
    const roomState: RoomSoundboardState = {
      room_id: ROOM_ID,
      is_encrypted_room: false,
      can_edit: false,
      can_edit_policy: false,
      policy: {
        enabled: true,
        allow_external_sounds: true,
        play_power_level: 0,
        version: 1,
      },
      packs: [
        {
          room_id: ROOM_ID,
          pack_key: "room_pack",
          display_name: "Room Pack",
          attribution: null,
          avatar_url: null,
          can_edit: false,
          raw_content_bytes: 256,
          scope: "room",
          sounds: [
            {
              shortcode: "bell",
              body: "Bell",
              url: "mxc://example.org/bell",
              emoji: "🔔",
              emoji_url: null,
              volume: 1,
              sha256: null,
              duration_ms: 500,
              size: 1024,
              mimetype: "audio/ogg",
              has_encrypted_file: false,
            },
          ],
        },
      ],
      parent_space_packs: [],
    };
    const setPreferences = vi.fn();
    const loadAccountSoundboardState = vi
      .fn()
      .mockRejectedValue(new Error("account state sync failed"));

    useSoundboardStore.setState({
      roomStateByKey: {
        [soundboardRoomStateKey(CLIENT_ID, ROOM_ID)]: roomState,
      },
      accountStateByClient: {},
      loadRoomSoundboardState: vi.fn().mockResolvedValue(roomState),
      loadAccountSoundboardState,
      setPreferences,
    });

    await act(async () => {
      root.render(<RoomSoundboardSettingsTab {...makeRoomSettingsContext()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const accountErrorBanner = container.querySelector(
      '[data-slot="room-soundboard-account-error"]',
    );
    expect(accountErrorBanner).not.toBeNull();
    expect(accountErrorBanner?.textContent).toContain("account state sync failed");

    const combobox = container.querySelector<HTMLButtonElement>(
      '[data-slot="room-soundboard-entrance-picker"] [data-slot="soundboard-entrance-combobox"]',
    );
    expect(combobox).not.toBeNull();
    expect(combobox?.disabled).toBe(true);
    await act(async () => {
      combobox?.click();
    });
    expect(setPreferences).not.toHaveBeenCalled();
  });
});
