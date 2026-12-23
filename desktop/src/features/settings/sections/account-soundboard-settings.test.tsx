// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountSoundboardState } from "@/core/types";
import {
  soundboardAudioEngine,
  useSoundboardAudioPreferenceStore,
  useSoundboardStore,
} from "@/features/soundboard";
import { AccountSoundboardSettings } from "./account-soundboard-settings";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const CLIENT_ID = "client-1";

describe("AccountSoundboardSettings", () => {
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
    document.body
      .querySelectorAll('[role="dialog"]')
      .forEach((node) => node.remove());
    vi.restoreAllMocks();
    useSoundboardStore.getState().reset();
  });

  it("shows vault recovery banner when vault_status is left_or_missing and triggers recreatePersonalVault", async () => {
    const missingVaultState: AccountSoundboardState = {
      vault_status: "left_or_missing",
      default_vault_room_id: null,
      vault_room_ids: ["!old-vault:example.org"],
      missing_vault_room_ids: ["!old-vault:example.org"],
      personal_packs: [],
      subscribed_packs: [],
      subscribed_refs: [],
      preferences: {
        favorites: [],
        room_entrances: {},
        version: 1,
      },
    };
    const loadAccountSoundboardState = vi
      .fn()
      .mockResolvedValue(missingVaultState);
    const recreatePersonalVault = vi.fn().mockResolvedValue({
      ...missingVaultState,
      vault_status: "ready",
    });

    useSoundboardStore.setState({
      accountStateByClient: { [CLIENT_ID]: missingVaultState },
      loadAccountSoundboardState,
      recreatePersonalVault,
    });

    await act(async () => {
      root.render(<AccountSoundboardSettings selectedClientId={CLIENT_ID} />);
    });

    const banner = container.querySelector(
      '[data-slot="soundboard-vault-recovery-banner"]',
    );
    expect(banner).not.toBeNull();

    const buttons = Array.from(banner?.querySelectorAll("button") ?? []);
    const keepBtn = buttons.find(
      (b) =>
        b.textContent?.includes("Create Fresh Vault")
        && !b.textContent?.includes("Prune"),
    );
    const purgeBtn = buttons.find((b) =>
      b.textContent?.includes("Prune Missing Refs"),
    );
    expect(keepBtn).toBeDefined();
    expect(purgeBtn).toBeDefined();

    await act(async () => {
      keepBtn?.click();
    });
    expect(recreatePersonalVault).toHaveBeenCalledWith(CLIENT_ID, false);

    await act(async () => {
      purgeBtn?.click();
    });
    expect(recreatePersonalVault).toHaveBeenCalledWith(CLIENT_ID, true);
  });

  it("enables Share on non-empty personal packs, disables it on empty packs, and opens the share dialog", async () => {
    const accountState: AccountSoundboardState = {
      vault_status: "ready",
      default_vault_room_id: "!vault:example.org",
      vault_room_ids: ["!vault:example.org"],
      missing_vault_room_ids: [],
      personal_packs: [
        {
          room_id: "!vault:example.org",
          pack_key: "empty_pack",
          display_name: "Empty Pack",
          attribution: null,
          avatar_url: null,
          can_edit: true,
          raw_content_bytes: 128,
          scope: "personal",
          sounds: [],
        },
        {
          room_id: "!vault:example.org",
          pack_key: "squad_pack",
          display_name: "Squad Pack",
          attribution: null,
          avatar_url: null,
          can_edit: true,
          raw_content_bytes: 512,
          scope: "personal",
          sounds: [
            {
              shortcode: "horn",
              body: "Air Horn",
              url: "mxc://example.org/horn",
              emoji: "📣",
              emoji_url: null,
              volume: 1,
              sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
              duration_ms: 1200,
              size: 4096,
              mimetype: "audio/ogg",
              has_encrypted_file: false,
            },
          ],
        },
      ],
      subscribed_packs: [],
      subscribed_refs: [],
      preferences: {
        favorites: [],
        room_entrances: {},
        version: 1,
      },
    };
    const sharePersonalPack = vi.fn().mockResolvedValue({
      room_id: "!shared-squad:example.org",
      pack_key: "squad_pack",
      created_room: true,
      invited_user_ids: [],
      failed_invites: [],
    });

    useSoundboardStore.setState({
      accountStateByClient: { [CLIENT_ID]: accountState },
      loadAccountSoundboardState: vi.fn().mockResolvedValue(accountState),
      sharePersonalPack,
    });

    await act(async () => {
      root.render(<AccountSoundboardSettings selectedClientId={CLIENT_ID} />);
    });

    const shareButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).filter((btn) => btn.textContent?.trim() === "Share");
    expect(shareButtons).toHaveLength(2);
    expect(shareButtons[0]?.disabled).toBe(true);
    expect(shareButtons[0]?.getAttribute("title")).toContain("at least one sound");
    expect(shareButtons[1]?.disabled).toBe(false);

    await act(async () => {
      shareButtons[1]?.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Share Squad Pack");

    const confirmBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (btn) => btn.textContent?.trim() === "Share Pack",
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.click();
      await Promise.resolve();
    });

    expect(sharePersonalPack).toHaveBeenCalledWith(CLIENT_ID, "squad_pack", []);
    expect(document.body.textContent).toContain(
      "https://matrix.to/#/!shared-squad%3Aexample.org",
    );
  });

  it("renders a lock indicator and disables cross-room preview for encrypted items inside a pre-existing subscribed pack", async () => {
    const previewSpy = vi
      .spyOn(soundboardAudioEngine, "previewSound")
      .mockResolvedValue({ status: "playing" });
    const accountState: AccountSoundboardState = {
      vault_status: "ready",
      default_vault_room_id: "!vault:example.org",
      vault_room_ids: ["!vault:example.org"],
      missing_vault_room_ids: [],
      personal_packs: [],
      subscribed_packs: [
        {
          room_id: "!secret-room:example.org",
          pack_key: "mixed",
          display_name: "Mixed Subscribed Pack",
          attribution: null,
          avatar_url: null,
          can_edit: false,
          raw_content_bytes: 512,
          scope: "subscribed",
          sounds: [
            {
              shortcode: "secret_clip",
              body: "Secret Clip",
              url: "mxc://example.org/secret",
              emoji: "🤫",
              emoji_url: null,
              volume: 1,
              sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
              duration_ms: 1000,
              size: 4096,
              mimetype: "audio/ogg",
              has_encrypted_file: true,
            },
            {
              shortcode: "plain_clip",
              body: "Plain Clip",
              url: "mxc://example.org/plain",
              emoji: "📣",
              emoji_url: null,
              volume: 1,
              sha256: null,
              duration_ms: 1000,
              size: 4096,
              mimetype: "audio/ogg",
              has_encrypted_file: false,
            },
          ],
        },
      ],
      subscribed_refs: [{ room_id: "!secret-room:example.org", pack_key: "mixed" }],
      preferences: {
        favorites: [],
        room_entrances: {},
        version: 1,
      },
    };

    useSoundboardStore.setState({
      accountStateByClient: { [CLIENT_ID]: accountState },
      loadAccountSoundboardState: vi.fn().mockResolvedValue(accountState),
    });

    await act(async () => {
      root.render(<AccountSoundboardSettings selectedClientId={CLIENT_ID} />);
    });

    const encryptedBtn = container.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-encrypted-badge"]',
    );
    expect(encryptedBtn).not.toBeNull();
    expect(encryptedBtn?.disabled).toBe(true);
    expect(encryptedBtn?.getAttribute("title")).toContain("restricted to its room");
    expect(encryptedBtn?.textContent).toContain("Secret Clip");

    await act(async () => {
      encryptedBtn?.click();
    });
    expect(previewSpy).not.toHaveBeenCalled();

    const plainBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.includes("Plain Clip"),
    );
    expect(plainBtn?.disabled).toBe(false);
    await act(async () => {
      plainBtn?.click();
    });
    expect(previewSpy).toHaveBeenCalledTimes(1);
  });

  it("lets the user pick and preview a default entrance sound (excluding encrypted clips) and toggle legacy call audio compatibility", async () => {
    useSoundboardAudioPreferenceStore
      .getState()
      .setLegacyCompatFallbackEnabled(false);
    const previewSpy = vi
      .spyOn(soundboardAudioEngine, "previewSound")
      .mockResolvedValue({ status: "playing" });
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

    const accountState: AccountSoundboardState = {
      vault_status: "ready",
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
          scope: "personal",
          sounds: [
            {
              shortcode: "chime",
              body: "Intro Chime",
              url: "mxc://example.org/chime",
              emoji: "🔔",
              emoji_url: null,
              volume: 0.9,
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
          room_id: "!other-secret:example.org",
          pack_key: "secret",
          display_name: "Secret",
          attribution: null,
          avatar_url: null,
          can_edit: false,
          raw_content_bytes: 256,
          scope: "subscribed",
          sounds: [
            {
              shortcode: "hidden_enc",
              body: "Hidden Encrypted",
              url: "mxc://example.org/hidden-enc",
              emoji: "🔒",
              emoji_url: null,
              volume: 1,
              sha256: null,
              duration_ms: 500,
              size: 1024,
              mimetype: "audio/ogg",
              has_encrypted_file: true,
            },
          ],
        },
      ],
      subscribed_refs: [],
      preferences: {
        favorites: [
          { room_id: "!vault:example.org", pack_key: "personal", shortcode: "chime" },
        ],
        default_entrance: null,
        room_entrances: {
          "!other:example.org": {
            room_id: "!vault:example.org",
            pack_key: "personal",
            shortcode: "chime",
          },
        },
        version: 1,
      },
    };

    useSoundboardStore.setState({
      accountStateByClient: { [CLIENT_ID]: accountState },
      loadAccountSoundboardState: vi.fn().mockResolvedValue(accountState),
      setPreferences,
    });

    await act(async () => {
      root.render(<AccountSoundboardSettings selectedClientId={CLIENT_ID} />);
    });

    const combobox = container.querySelector<HTMLButtonElement>(
      '[data-slot="account-soundboard-entrance-picker"] [data-slot="soundboard-entrance-combobox"]',
    );
    expect(combobox).not.toBeNull();
    expect(combobox?.textContent).toContain("None");

    // Open combobox -> lists Intro Chime, excludes Hidden Encrypted.
    await act(async () => {
      combobox?.click();
    });
    const options = Array.from(
      document.body.querySelectorAll<HTMLElement>("[cmdk-item]"),
    );
    expect(options.some((item) => item.textContent?.includes("Intro Chime"))).toBe(true);
    expect(options.some((item) => item.textContent?.includes("Hidden Encrypted"))).toBe(false);

    const chimeOption = options.find((item) =>
      item.textContent?.includes("Intro Chime"),
    );
    await act(async () => {
      chimeOption?.click();
      await Promise.resolve();
    });

    expect(setPreferences).toHaveBeenCalledWith(CLIENT_ID, {
      ...accountState.preferences,
      default_entrance: {
        room_id: "!vault:example.org",
        pack_key: "personal",
        shortcode: "chime",
      },
    });

    // Preview button plays the selected entrance clip.
    const previewBtn = container.querySelector<HTMLButtonElement>(
      '[data-slot="account-soundboard-entrance-picker"] [data-slot="soundboard-entrance-preview-button"]',
    );
    expect(previewBtn?.disabled).toBe(false);
    await act(async () => {
      previewBtn?.click();
    });
    expect(previewSpy).toHaveBeenCalledTimes(1);

    // Legacy call audio compatibility toggle updates device-local store.
    const compatSwitch = container.querySelector<HTMLButtonElement>(
      '[data-slot="account-soundboard-legacy-compat-switch"]',
    );
    expect(compatSwitch).not.toBeNull();
    expect(compatSwitch?.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      compatSwitch?.click();
    });
    expect(
      useSoundboardAudioPreferenceStore.getState().legacyCompatFallbackEnabled,
    ).toBe(true);
    useSoundboardAudioPreferenceStore
      .getState()
      .setLegacyCompatFallbackEnabled(false);
  });

  it("disables default entrance picker and never calls setPreferences when accountState is missing", async () => {
    const setPreferences = vi.fn();
    useSoundboardStore.setState({
      accountStateByClient: {},
      loadingAccountByClient: { [CLIENT_ID]: false },
      loadAccountSoundboardState: vi
        .fn()
        .mockRejectedValue(new Error("failed to load account soundboard")),
      setPreferences,
    });

    await act(async () => {
      root.render(<AccountSoundboardSettings selectedClientId={CLIENT_ID} />);
      await Promise.resolve();
    });

    const combobox = container.querySelector<HTMLButtonElement>(
      '[data-slot="account-soundboard-entrance-picker"] [data-slot="soundboard-entrance-combobox"]',
    );
    expect(combobox).not.toBeNull();
    expect(combobox?.disabled).toBe(true);
    await act(async () => {
      combobox?.click();
    });
    expect(setPreferences).not.toHaveBeenCalled();
  });

  it("renders built-in Tungstn pack card with preview buttons and includes it in entrance options", async () => {
    const accountState: AccountSoundboardState = {
      vault_status: "not_created",
      default_vault_room_id: null,
      vault_room_ids: [],
      missing_vault_room_ids: [],
      personal_packs: [],
      subscribed_packs: [],
      subscribed_refs: [],
      builtin_packs: [
        {
          room_id: "!builtin:tungstn.invalid",
          pack_key: "tungstn",
          display_name: "Tungstn",
          attribution: "Built-in Tungstn soundboard",
          avatar_url: null,
          can_edit: false,
          raw_content_bytes: 0,
          scope: "built_in",
          sounds: [
            {
              shortcode: "airhorn",
              body: "Airhorn",
              url: "mxc://builtin.tungstn.invalid/airhorn",
              emoji: "📣",
              emoji_url: null,
              volume: 1,
              sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
              duration_ms: 1557,
              size: 16435,
              mimetype: "audio/ogg",
              has_encrypted_file: false,
            },
          ],
        },
      ],
      preferences: {
        favorites: [],
        default_entrance: {
          room_id: "!builtin:tungstn.invalid",
          pack_key: "tungstn",
          shortcode: "airhorn",
        },
        room_entrances: {},
        version: 1,
      },
    };
    const previewSpy = vi
      .spyOn(soundboardAudioEngine, "previewSound")
      .mockResolvedValue({ status: "playing" });
    useSoundboardStore.setState({
      accountStateByClient: { [CLIENT_ID]: accountState },
      loadAccountSoundboardState: vi.fn().mockResolvedValue(accountState),
    });

    await act(async () => {
      root.render(<AccountSoundboardSettings selectedClientId={CLIENT_ID} />);
    });

    const defaultCard = container.querySelector(
      '[data-slot="account-soundboard-default-packs"]',
    );
    expect(defaultCard).not.toBeNull();
    expect(defaultCard?.textContent).toContain("Tungstn");
    expect(defaultCard?.textContent).toContain("Built-in");
    expect(defaultCard?.textContent).toContain("Airhorn");

    const entranceCombo = container.querySelector<HTMLButtonElement>(
      '[data-slot="account-soundboard-entrance-picker"] [data-slot="soundboard-entrance-combobox"]',
    );
    expect(entranceCombo?.textContent).toContain("Airhorn (Tungstn)");

    const previewBtn = Array.from(
      defaultCard?.querySelectorAll("button") ?? [],
    ).find((button) => button.textContent?.includes("Airhorn"));
    expect(previewBtn).toBeDefined();
    await act(async () => {
      previewBtn?.click();
    });
    expect(previewSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({
          accountId: CLIENT_ID,
          mxc: "mxc://builtin.tungstn.invalid/airhorn",
        }),
      }),
    );
  });
});
