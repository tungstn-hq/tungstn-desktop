// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmoticonUsage, type EmoticonPack } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { AccountEmoticonsSettingsSection } from "./account-emoticons-settings";

const bridge = vi.hoisted(() => ({
  eagerlyEmojiCache: vi.fn(),
  runEmojiRepairWorker: vi.fn(),
  getAccountEmoticonState: vi.fn(),
  createAccountEmoticonPack: vi.fn(),
  createAccountEmoticonPackFile: vi.fn(),
  updateAccountEmoticonPack: vi.fn(),
  updateAccountEmoticonPackFile: vi.fn(),
  deleteAccountEmoticonPack: vi.fn(),
  createAccountEmoticon: vi.fn(),
  createAccountEmoticonFile: vi.fn(),
  updateAccountEmoticon: vi.fn(),
  updateAccountEmoticonFile: vi.fn(),
  deleteAccountEmoticon: vi.fn(),
  getPreference: vi.fn(),
  setPreference: vi.fn(),
}));
vi.mock("@/core/bridge/emoji", () => bridge);
vi.mock("@/core/bridge/profile", () => bridge);
vi.mock("@/core/bridge/preferences", () => bridge);

function favorite(roomId: string, roomName: string | null, packName: string) {
  return { room_id: roomId, room_name: roomName, pack: { state_key: packName, name: packName } };
}

describe("account emoji download and repair options", () => {
  let container: HTMLDivElement;
  let root: Root;
  const preferences = new Map<string, boolean>();

  beforeEach(() => {
    vi.resetAllMocks();
    preferences.clear();
    bridge.getPreference.mockImplementation(async (key: string) => preferences.get(key) ?? null);
    bridge.setPreference.mockImplementation(async (key: string, value: boolean) => {
      preferences.set(key, value);
    });
    bridge.getAccountEmoticonState.mockResolvedValue({ global_packs: [] });
    bridge.runEmojiRepairWorker.mockResolvedValue({
      published_count: 1, claimed_count: 2, skipped_count: 3, failed_count: 4,
    });
    useClientStore.setState({ activeClientId: "a" });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render() {
    await act(async () => root.render(<AccountEmoticonsSettingsSection />));
  }

  function toggle(id: string) {
    return container.querySelector<HTMLButtonElement>(`#${id}[role="switch"]`)!;
  }

  function action(text: string) {
    const button = [...container.querySelectorAll("button")].find((item) => item.textContent === text);
    if (!button) throw new Error(`Missing button: ${text}`);
    return button;
  }

  it("shows an empty state only when downloads are enabled and keeps manual repairs separate", async () => {
    await render();
    const download = toggle("emoji-download-options");
    const repair = toggle("emoji-repair-participation");
    const downloadLabel = container.querySelector<HTMLLabelElement>(`label[for="${download.id}"]`);
    const repairLabel = container.querySelector<HTMLLabelElement>(`label[for="${repair.id}"]`);
    expect(downloadLabel?.textContent).toBe("Show emoji download options");
    expect(repairLabel?.textContent).toBe("Help repair room emoji");
    expect(container.querySelector(`#${download.getAttribute("aria-describedby")}`)?.textContent).toContain("favorite packs");
    expect(container.querySelector(`#${repair.getAttribute("aria-describedby")}`)?.textContent).toContain("upload a verified copy");

    expect(container.querySelector("[data-settings-control-row]")).toBeNull();
    for (const [settingId, switchEl, labelEl] of [
      ["setting-account.eager-emoji-caching", download, downloadLabel],
      ["setting-account.participate-emoji-repair", repair, repairLabel],
    ] as const) {
      const row = container.querySelector<HTMLElement>(`[data-setting-id="${settingId}"]`);
      expect(row).not.toBeNull();
      expect(row?.classList.contains("flex")).toBe(true);
      expect(row?.classList.contains("items-start")).toBe(true);
      expect(row?.classList.contains("justify-between")).toBe(true);
      expect(switchEl.classList.contains("mt-0.5")).toBe(true);
      expect(labelEl?.classList.contains("text-sm")).toBe(true);
      expect(labelEl?.classList.contains("font-medium")).toBe(true);
      expect(labelEl?.classList.contains("break-words")).toBe(true);
    }

    expect(download.getAttribute("aria-checked")).toBe("false");
    expect(repair.getAttribute("aria-checked")).toBe("false");
    const empty = "Add a room or space pack to your favorites to see download options here.";
    expect(container.textContent).not.toContain(empty);
    await act(async () => download.click());
    expect(container.textContent).toContain(empty);
    await act(async () => download.click());
    expect(container.textContent).not.toContain(empty);
    expect(bridge.eagerlyEmojiCache).not.toHaveBeenCalled();
    expect(bridge.runEmojiRepairWorker).not.toHaveBeenCalled();
    expect(preferences.get("accounts.a.emoji.eager_cache")).toBe(false);

    await act(async () => action("Check for emoji repairs").click());
    expect(bridge.runEmojiRepairWorker).toHaveBeenCalledExactlyOnceWith("a");
    expect(container.textContent).toContain("Published 1, claimed 2, skipped 3, failed 4.");
    expect(repair.getAttribute("aria-checked")).toBe("false");
    await act(async () => repair.click());
    expect(preferences.get("accounts.a.emoji.repair_participation")).toBe(true);
    expect(bridge.runEmojiRepairWorker).toHaveBeenCalledTimes(2);
    expect(bridge.eagerlyEmojiCache).not.toHaveBeenCalled();
  });

  it("offers one save per room and reports only the command's count of new files", async () => {
    bridge.getAccountEmoticonState.mockResolvedValue({ global_packs: [
      favorite("!fox", null, "Pack one"), favorite("!fox", "Fox den", "Pack two"),
      favorite("!id:example.org", null, "Pack three"),
    ] });
    await render();
    expect(container.textContent).not.toContain("Save emoji from");
    await act(async () => toggle("emoji-download-options").click());
    const saveButtons = [...container.querySelectorAll("button")].filter((b) => b.textContent?.startsWith("Save emoji from"));
    expect(saveButtons.map((b) => b.textContent)).toEqual(["Save emoji from Fox den", "Save emoji from !id:example.org"]);
    expect(bridge.eagerlyEmojiCache).not.toHaveBeenCalled();

    const saveFox = action("Save emoji from Fox den");
    const saveById = action("Save emoji from !id:example.org");
    let finish!: (count: number) => void;
    bridge.eagerlyEmojiCache.mockReturnValueOnce(new Promise<number>((resolve) => { finish = resolve; }));
    await act(async () => saveFox.click());
    expect(bridge.eagerlyEmojiCache).toHaveBeenCalledExactlyOnceWith("a", "!fox");
    expect(saveFox.textContent).toBe("Saving…");
    expect(saveById.textContent).toBe("Save emoji from !id:example.org");
    expect(saveById.disabled).toBe(true);
    await act(async () => finish(1));
    expect(container.textContent).toContain("Saved 1 new file from Fox den.");
    bridge.eagerlyEmojiCache.mockResolvedValue(0);
    await act(async () => saveById.click());
    expect(bridge.eagerlyEmojiCache).toHaveBeenLastCalledWith("a", "!id:example.org");
    expect(container.textContent).toContain("Saved 0 new files from !id:example.org.");
  });

  it("scopes favorite rooms, preferences and pending save results to their original account", async () => {
    let finish!: (count: number) => void;
    bridge.eagerlyEmojiCache.mockReturnValue(new Promise<number>((resolve) => { finish = resolve; }));
    bridge.getAccountEmoticonState.mockImplementation(async (clientId: string) => ({
      global_packs: [favorite("!shared", clientId === "a" ? "Room A" : "Room B", "Pack")],
    }));
    await render();
    await act(async () => toggle("emoji-download-options").click());
    await act(async () => action("Save emoji from Room A").click());
    await act(async () => useClientStore.setState({ activeClientId: "b" }));
    expect(toggle("emoji-download-options").getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle("emoji-download-options").click());
    expect(action("Save emoji from Room B").disabled).toBe(false);
    await act(async () => finish(12));
    expect(container.textContent).not.toContain("Room A");
    expect(container.textContent).not.toContain("12 new files");
    bridge.eagerlyEmojiCache.mockResolvedValueOnce(2);
    await act(async () => action("Save emoji from Room B").click());
    expect(bridge.eagerlyEmojiCache).toHaveBeenLastCalledWith("b", "!shared");
    expect(container.textContent).toContain("Saved 2 new files from Room B.");
    await act(async () => useClientStore.setState({ activeClientId: "a" }));
    expect(action("Save emoji from Room A").disabled).toBe(false);
    expect(container.textContent).not.toContain("Room B");
  });

  it("manages personal emoji packs with the shared base form, pack card, and item card", async () => {
    const ownedPack: EmoticonPack = {
      id: "my-pack",
      state_key: "my-pack",
      name: "My Pack",
      avatar_url: null,
      usage: EmoticonUsage.All,
      emoticons: [
        {
          shortcode: "party_cat",
          url: "mxc://example.org/party_cat",
          display_name: "Party Cat",
          body: null,
          usage: EmoticonUsage.All,
          image: {
            key: "party_cat",
            url: "mxc://example.org/party_cat",
            display_name: "Party Cat",
            body: null,
          },
          emoji_id: null,
          pack_ref: null,
          sha256: null,
          mime: null,
          width: null,
          height: null,
          repair_url: null,
          repair_mirrors: [],
          local_url: null,
          has_local_verified_copy: false,
          last_fetch_failed_at: null,
          last_validated_at: null,
          last_validated_url: null,
          last_request_opened_at: null,
          last_request_claimed_at: null,
          last_repair_published_at: null,
          bad_candidate_urls: [],
          bad_publishers: [],
          missing_sidecar: false,
        },
      ],
      image_pack: {
        id: "my-pack",
        state_key: "my-pack",
        display_name: "My Pack",
        avatar_url: null,
        usage: EmoticonUsage.All,
        images: [
          {
            key: "party_cat",
            url: "mxc://example.org/party_cat",
            display_name: "Party Cat",
            body: null,
          },
        ],
      },
    };
    bridge.getAccountEmoticonState.mockResolvedValue({
      owned_packs: [ownedPack],
      global_packs: [],
    });
    bridge.createAccountEmoticonPack.mockResolvedValue(undefined);
    bridge.updateAccountEmoticon.mockResolvedValue(undefined);

    await render();

    // Open New Pack form and verify shared labeled controls.
    await act(async () => action("New Pack").click());
    const packNameLabel = [...container.querySelectorAll<HTMLLabelElement>("label")].find(
      (label) => label.textContent?.trim() === "Pack name",
    );
    const usageLabelEl = [...container.querySelectorAll<HTMLLabelElement>("label")].find(
      (label) => label.textContent?.trim() === "Use items as",
    );
    expect(packNameLabel).toBeDefined();
    expect(usageLabelEl).toBeDefined();
    const packNameInput = container.querySelector<HTMLInputElement>(`#${CSS.escape(packNameLabel!.htmlFor)}`)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(packNameInput, "Personal Pack");
      packNameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => action("Create Pack").click());
    expect(bridge.createAccountEmoticonPack).toHaveBeenCalledExactlyOnceWith(
      "a",
      "Personal Pack",
      EmoticonUsage.All,
      undefined,
      undefined,
    );

    // Pack card and item card match shared surface classes and support inline edit.
    const editItemBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Edit :party_cat:"]');
    expect(editItemBtn).not.toBeNull();
    const itemCard = editItemBtn?.closest<HTMLElement>("div.rounded-xl");
    expect(itemCard?.classList.contains("bg-background/70")).toBe(true);
    expect(itemCard?.textContent).toContain("Party Cat");

    await act(async () => editItemBtn!.click());
    const shortcodeInput = itemCard!.querySelector<HTMLInputElement>('input[aria-label="Shortcode"]')!;
    await act(async () => {
      setter?.call(shortcodeInput, "super_cat");
      shortcodeInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      const saveBtn = [...itemCard!.querySelectorAll<HTMLButtonElement>("button")].find(
        (item) => item.textContent?.trim() === "Save",
      )!;
      saveBtn.click();
    });
    expect(bridge.updateAccountEmoticon).toHaveBeenCalledExactlyOnceWith(
      "a",
      "my-pack",
      "party_cat",
      "super_cat",
      EmoticonUsage.All,
      undefined,
      undefined,
    );
  });

  it("routes personal pack icon uploads through the file bridge and rejects files over 8 MiB", async () => {
    bridge.getAccountEmoticonState.mockResolvedValue({
      owned_packs: [],
      global_packs: [],
    });
    bridge.createAccountEmoticonPackFile.mockResolvedValue(undefined);

    await render();
    await act(async () => action("New Pack").click());

    const packNameLabel = [...container.querySelectorAll<HTMLLabelElement>("label")].find(
      (label) => label.textContent?.trim() === "Pack name",
    )!;
    const packNameInput = container.querySelector<HTMLInputElement>(`#${CSS.escape(packNameLabel.htmlFor)}`)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(packNameInput, "Icon Pack");
      packNameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const oversized = new File([new Uint8Array(8 * 1024 * 1024 + 1)], "huge.webp", {
      type: "image/webp",
    });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [oversized] });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("8 MiB");
    expect(bridge.createAccountEmoticonPackFile).not.toHaveBeenCalled();

    const validIcon = new File([new Uint8Array([137, 80, 78, 71])], "icon.png", {
      type: "image/png",
    });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [validIcon] });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => action("Create Pack").click());

    expect(bridge.createAccountEmoticonPackFile).toHaveBeenCalledExactlyOnceWith(
      "a",
      "Icon Pack",
      EmoticonUsage.All,
      validIcon,
    );
    expect(bridge.createAccountEmoticonPack).not.toHaveBeenCalled();
  });
});
