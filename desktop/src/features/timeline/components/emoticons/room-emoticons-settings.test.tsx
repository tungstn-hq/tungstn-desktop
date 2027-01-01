// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EmoticonUsage,
  RoomType,
  type Emoticon,
  type EmoticonPack,
  type RoomEmoticonState,
  type RoomSummary,
  type TungstnEmojiRepairRequest,
} from "@/core/types";
import * as sharedEmoticons from "@/shared/emoticons";
import { RoomEmoticonsSettings } from "./room-emoticons-settings";

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomEmoticonState: vi.fn(),
  createRoomEmoticonPack: vi.fn(),
  createRoomEmoticonPackFile: vi.fn(),
  updateRoomEmoticonPack: vi.fn(),
  updateRoomEmoticonPackFile: vi.fn(),
  deleteRoomEmoticonPack: vi.fn(),
  migrateRoomEmoticonPack: vi.fn(),
  createRoomEmoticon: vi.fn(),
  createRoomEmoticonFile: vi.fn(),
  updateRoomEmoticon: vi.fn(),
  updateRoomEmoticonFile: vi.fn(),
  deleteRoomEmoticon: vi.fn(),
  synthesizeRoomMissingEmoticonSidecars: vi.fn(),
  relinkRoomEmoticonMetadata: vi.fn(),
  requestRoomEmoticonRepair: vi.fn(),
  deleteRoomEmoticonRepairRequest: vi.fn(),
}));

const profileBridgeMocks = vi.hoisted(() => ({
  getAccountEmoticonState: vi.fn(),
  addGlobalEmoticonPack: vi.fn(),
  removeGlobalEmoticonPack: vi.fn(),
}));

const clipboardMocks = vi.hoisted(() => ({
  writeClipboardText: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => roomBridgeMocks);
vi.mock("@/core/bridge/profile", () => profileBridgeMocks);
vi.mock("@/lib/clipboard", () => clipboardMocks);
vi.mock("./emoticon-healing", () => ({
  trackRoomEmoticonFailure: vi.fn(),
  trackRoomEmoticonValidation: vi.fn(),
}));

function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!room:example.org",
    display_name: "Fox Den",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: false,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 4,
    ...overrides,
  };
}

function makeEmoticon(
  shortcode: string,
  overrides: Partial<Emoticon> = {},
): Emoticon {
  const url = overrides.url ?? `mxc://example.org/${shortcode}`;
  const displayName = overrides.display_name ?? null;
  const body = overrides.body ?? null;
  const usage = overrides.usage ?? EmoticonUsage.All;
  return {
    shortcode,
    url,
    display_name: displayName,
    body,
    usage,
    image: {
      key: shortcode,
      url,
      display_name: displayName,
      body,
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
    ...overrides,
  };
}

function makePack(
  stateKey: string,
  name: string,
  emoticons: Emoticon[],
  usage: EmoticonUsage = EmoticonUsage.All,
  eventType?: string,
): EmoticonPack {
  return {
    id: stateKey,
    state_key: stateKey,
    name,
    avatar_url: null,
    usage,
    emoticons,
    ...(eventType !== undefined ? { event_type: eventType } : {}),
    image_pack: {
      id: stateKey,
      state_key: stateKey,
      display_name: name,
      avatar_url: null,
      usage,
      images: emoticons.map((item) => item.image),
    },
  };
}

function makeState(overrides: Partial<RoomEmoticonState> = {}): RoomEmoticonState {
  const packs = overrides.packs ?? [];
  return {
    packs,
    image_packs: packs.map((pack) => pack.image_pack),
    can_edit: true,
    can_repair: false,
    emoji_meta: [],
    emoji_repairs: [],
    missing_sidecars: [],
    orphaned_meta: [],
    repair_requests: [],
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("RoomEmoticonsSettings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.resetAllMocks();
    clipboardMocks.writeClipboardText.mockResolvedValue(undefined);
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue({
      owned_packs: [],
      global_packs: [],
    });
    profileBridgeMocks.addGlobalEmoticonPack.mockResolvedValue(undefined);
    profileBridgeMocks.removeGlobalEmoticonPack.mockResolvedValue(undefined);
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(makeState());
    roomBridgeMocks.createRoomEmoticonPack.mockResolvedValue(undefined);
    roomBridgeMocks.createRoomEmoticonPackFile.mockResolvedValue(undefined);
    roomBridgeMocks.updateRoomEmoticonPack.mockResolvedValue(undefined);
    roomBridgeMocks.updateRoomEmoticonPackFile.mockResolvedValue(undefined);
    roomBridgeMocks.deleteRoomEmoticonPack.mockResolvedValue(undefined);
    roomBridgeMocks.migrateRoomEmoticonPack.mockResolvedValue(undefined);
    roomBridgeMocks.createRoomEmoticon.mockResolvedValue(undefined);
    roomBridgeMocks.createRoomEmoticonFile.mockResolvedValue(undefined);
    roomBridgeMocks.updateRoomEmoticon.mockResolvedValue(undefined);
    roomBridgeMocks.updateRoomEmoticonFile.mockResolvedValue(undefined);
    roomBridgeMocks.deleteRoomEmoticon.mockResolvedValue(undefined);
    roomBridgeMocks.requestRoomEmoticonRepair.mockResolvedValue(undefined);
    roomBridgeMocks.deleteRoomEmoticonRepairRequest.mockResolvedValue(undefined);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function render(room = makeRoom()) {
    await act(async () => {
      root.render(<RoomEmoticonsSettings room={room} />);
    });
  }

  function findButton(label: string, scope: ParentNode = container): HTMLButtonElement | null {
    return (
      Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
  }

  function getButton(label: string, scope: ParentNode = container): HTMLButtonElement {
    const button = findButton(label, scope);
    if (!button) throw new Error(`Missing button: ${label}`);
    return button;
  }

  function getButtonByAriaLabel(ariaLabel: string, scope: ParentNode = container): HTMLButtonElement {
    const button = scope.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`);
    if (!button) throw new Error(`Missing button with aria-label: ${ariaLabel}`);
    return button;
  }

  function findLabel(text: string): HTMLLabelElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
        (label) => label.textContent?.trim() === text,
      ) ?? null
    );
  }

  it("renders inside SettingsPanel with shared New Pack form labels, Enter/Escape handling, and elevated empty state", async () => {
    await render();

    const subheading = container.querySelector<HTMLElement>("[data-settings-subheading]");
    expect(subheading?.textContent).toBe("Room packs");
    expect(subheading?.nextElementSibling).toBeNull();

    // Empty packs state uses elevated bg-card styling instead of SettingsFieldRow.
    const emptyState = Array.from(container.querySelectorAll<HTMLElement>("div")).find(
      (element) => element.textContent?.trim() === "No room emoji packs yet.",
    );
    expect(emptyState).toBeDefined();
    expect(emptyState?.classList.contains("bg-card")).toBe(true);
    expect(emptyState?.classList.contains("rounded-xl")).toBe(true);
    expect(emptyState?.classList.contains("bg-background/40")).toBe(false);

    // No SettingsSubsection divided sections remain.
    const sections = Array.from(container.querySelectorAll<HTMLElement>("section"));
    expect(sections).toHaveLength(1);
    expect(sections[0]?.classList.contains("border-t")).toBe(false);

    // Open New Pack form.
    await act(async () => {
      getButton("New Pack").click();
    });

    const packNameLabel = findLabel("Pack name");
    const usageLabelEl = findLabel("Use items as");
    expect(packNameLabel).not.toBeNull();
    expect(usageLabelEl).not.toBeNull();
    expect(packNameLabel?.classList.contains("text-sm")).toBe(true);
    expect(packNameLabel?.classList.contains("font-medium")).toBe(true);
    expect(usageLabelEl?.classList.contains("text-sm")).toBe(true);
    expect(usageLabelEl?.classList.contains("font-medium")).toBe(true);

    const packNameInput = container.querySelector<HTMLInputElement>(`#${CSS.escape(packNameLabel!.htmlFor)}`);
    const usageTrigger = container.querySelector<HTMLButtonElement>(`#${CSS.escape(usageLabelEl!.htmlFor)}`);
    expect(packNameInput).not.toBeNull();
    expect(usageTrigger).not.toBeNull();
    expect(usageTrigger?.classList.contains("w-full")).toBe(true);
    expect(usageTrigger?.classList.contains("min-w-0")).toBe(true);

    // Form card uses elevated bg-card styling.
    const formCard = packNameInput?.closest<HTMLElement>("div.bg-card");
    expect(formCard).not.toBeNull();
    expect(formCard?.classList.contains("rounded-xl")).toBe(true);
    expect(formCard?.classList.contains("p-5")).toBe(true);

    // Escape cancels the form.
    await act(async () => {
      setInputValue(packNameInput!, "Draft Pack");
    });
    await act(async () => {
      packNameInput!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(findButton("New Pack")).not.toBeNull();
    expect(roomBridgeMocks.createRoomEmoticonPack).not.toHaveBeenCalled();

    // Reopen and submit via Enter.
    await act(async () => {
      getButton("New Pack").click();
    });
    const reopenedLabel = findLabel("Pack name");
    const reopenedInput = container.querySelector<HTMLInputElement>(`#${CSS.escape(reopenedLabel!.htmlFor)}`)!;
    expect(reopenedInput.value).toBe("");

    await act(async () => {
      setInputValue(reopenedInput, "  Party Pack  ");
    });
    await act(async () => {
      reopenedInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(roomBridgeMocks.createRoomEmoticonPack).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "Party Pack",
      EmoticonUsage.All,
      undefined,
      undefined,
    );
  });

  it("renders shared pack & item cards with favorite toggle, edit/delete dialogs, filter, display name, health badge, and repair controls", async () => {
    const blobcat = makeEmoticon("blobcat", {
      display_name: "Blob Cat",
      emoji_id: "te_blobcat",
      sha256: "sha256:abc123",
      has_local_verified_copy: true,
    });
    const extraEmotes = Array.from({ length: 8 }, (_, index) => makeEmoticon(`emote_${index + 1}`));
    const pack = makePack("pack-1", "Party Pack", [blobcat, ...extraEmotes], EmoticonUsage.All);
    const repairRequest: TungstnEmojiRepairRequest = {
      emoji_id: "te_blobcat",
      requested_by: "@alice:example.org",
      requested_at: 1_700_000_000_000,
      attempts: 1,
      claimed_by: null,
      claimed_until: null,
      last_error: null,
      last_known_url: null,
      sha256: "sha256:abc123",
    };

    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [pack],
        can_edit: true,
        can_repair: true,
      }),
    );
    roomBridgeMocks.requestRoomEmoticonRepair.mockResolvedValue(repairRequest);

    await render();

    // Health summary uses elevated bg-card styling rather than SettingsFieldRow.
    const healthButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.includes("Emoji health"),
    );
    expect(healthButton).toBeDefined();
    expect(healthButton?.parentElement?.classList.contains("bg-card")).toBe(true);
    expect(healthButton?.parentElement?.classList.contains("bg-background/40")).toBe(false);

    // Pack card uses elevated bg-card styling.
    const packTitleEl = Array.from(container.querySelectorAll<HTMLElement>("div")).find(
      (element) => element.textContent === "Party Pack",
    );
    const packCard = packTitleEl?.closest<HTMLElement>("div.bg-card");
    expect(packCard).not.toBeNull();
    expect(packCard?.classList.contains("p-5")).toBe(true);
    expect(packCard?.textContent).toContain("9 emoji");
    expect(packCard?.textContent).toContain("Emoji & Sticker");

    // Favorite toggle calls profileBridge.
    const favoriteBtn = getButton("Favorite");
    expect(favoriteBtn.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      favoriteBtn.click();
    });
    expect(profileBridgeMocks.addGlobalEmoticonPack).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "pack-1",
    );
    const favoritedBtn = getButton("Favorited");
    expect(favoritedBtn.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      favoritedBtn.click();
    });
    expect(profileBridgeMocks.removeGlobalEmoticonPack).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "pack-1",
    );

    // Add Emoji toggles batch upload panel.
    await act(async () => {
      getButton("Add Emoji").click();
    });
    expect(container.textContent).toContain("Drop images here to add to this pack");
    await act(async () => {
      getButton("Cancel").click();
    });
    expect(container.textContent).not.toContain("Drop images here to add to this pack");

    // Edit Pack drawer has linked Pack name and Use items as labels.
    await act(async () => {
      getButton("Edit Pack").click();
    });
    const editPackNameLabel = findLabel("Pack name");
    const editPackUsageLabel = findLabel("Use items as");
    expect(editPackNameLabel).not.toBeNull();
    expect(editPackUsageLabel).not.toBeNull();
    const editPackNameInput = container.querySelector<HTMLInputElement>(
      `#${CSS.escape(editPackNameLabel!.htmlFor)}`,
    )!;
    const editPackUsageTrigger = container.querySelector<HTMLButtonElement>(
      `#${CSS.escape(editPackUsageLabel!.htmlFor)}`,
    )!;
    expect(editPackNameInput.value).toBe("Party Pack");
    expect(editPackUsageTrigger.classList.contains("w-full")).toBe(true);
    expect(editPackUsageTrigger.classList.contains("min-w-0")).toBe(true);

    await act(async () => {
      setInputValue(editPackNameInput, "Renamed Pack");
    });
    await act(async () => {
      getButton("Save Pack").click();
    });
    expect(roomBridgeMocks.updateRoomEmoticonPack).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "pack-1",
      "Renamed Pack",
      EmoticonUsage.All,
      undefined,
      undefined,
    );

    // Shortcode filter appears when pack has > 8 items and has an accessible label.
    const filterInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Filter shortcodes"]',
    );
    expect(filterInput).not.toBeNull();
    expect(filterInput?.placeholder).toBe("Filter shortcodes…");
    await act(async () => {
      setInputValue(filterInput!, "blobcat");
    });
    expect(findButton(":blobcat:")).not.toBeNull();
    expect(findButton(":emote_1:")).toBeNull();

    await act(async () => {
      setInputValue(filterInput!, "does_not_exist");
    });
    expect(container.textContent).toContain("No emoji match that filter.");

    await act(async () => {
      setInputValue(filterInput!, "blobcat");
    });

    // Item card uses recessed bg-background/70 styling (not SettingsFieldRow).
    const copyBtn = getButton(":blobcat:");
    const itemCard = copyBtn.closest<HTMLElement>("div.rounded-xl");
    expect(itemCard).not.toBeNull();
    expect(itemCard?.classList.contains("bg-background/70")).toBe(true);
    expect(itemCard?.classList.contains("bg-background/40")).toBe(false);
    expect(itemCard?.textContent).toContain("Blob Cat");
    expect(itemCard?.textContent).toContain("Saved on this device");

    // Copy shortcode works.
    await act(async () => {
      copyBtn.click();
    });
    expect(clipboardMocks.writeClipboardText).toHaveBeenCalledExactlyOnceWith(":blobcat:");

    // Request and clear repair on item card.
    await act(async () => {
      getButton("Request Repair", itemCard!).click();
    });
    expect(roomBridgeMocks.requestRoomEmoticonRepair).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "te_blobcat",
    );
    expect(itemCard?.textContent).toContain("Repair requested");
    await act(async () => {
      getButton("Clear", itemCard!).click();
    });
    expect(roomBridgeMocks.deleteRoomEmoticonRepairRequest).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "te_blobcat",
    );

    // Inline edit emoji.
    await act(async () => {
      getButtonByAriaLabel("Edit :blobcat:", itemCard!).click();
    });
    const shortcodeInput = itemCard!.querySelector<HTMLInputElement>('input[aria-label="Shortcode"]')!;
    expect(shortcodeInput.value).toBe("blobcat");
    await act(async () => {
      setInputValue(shortcodeInput, "super_blob");
    });
    await act(async () => {
      getButton("Save", itemCard!).click();
    });
    expect(roomBridgeMocks.updateRoomEmoticon).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "pack-1",
      "blobcat",
      "super_blob",
      EmoticonUsage.All,
      undefined,
      undefined,
    );

    // Delete emoji dialog uses accessible named label and confirms deletion;
    // dropping from 9 to 8 hides filter and shows remaining emoji instead of stranding on no-matches.
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValueOnce(
      makeState({
        packs: [makePack("pack-1", "Party Pack", extraEmotes)],
      }),
    );
    await act(async () => {
      getButtonByAriaLabel("Delete :blobcat:", itemCard!).click();
    });
    expect(document.body.textContent).toContain("Delete :blobcat:?");
    const dialogDeleteEmojiBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.trim() === "Delete" && !container.contains(button),
    );
    expect(dialogDeleteEmojiBtn).toBeDefined();
    await act(async () => {
      dialogDeleteEmojiBtn!.click();
    });
    expect(roomBridgeMocks.deleteRoomEmoticon).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "pack-1",
      "blobcat",
    );
    expect(container.querySelector('input[aria-label="Filter shortcodes"]')).toBeNull();
    expect(findButton(":emote_1:")).not.toBeNull();
    expect(container.textContent).not.toContain("No emoji match that filter.");

    // Delete pack dialog confirms deletion.
    await act(async () => {
      getButton("Delete", packCard!).click();
    });
    expect(document.body.textContent).toContain("Delete “Party Pack”?");
    const confirmDeletePackBtn = getButton("Delete Pack", document.body);
    await act(async () => {
      confirmDeletePackBtn.click();
    });
    expect(roomBridgeMocks.deleteRoomEmoticonPack).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "pack-1",
    );
  });

  it("hides mutation controls in read-only mode while preserving Favorite toggle and shortcode copy", async () => {
    const filledPack = makePack("pack-1", "Shared Pack", [
      makeEmoticon("fox_wave", { display_name: "Fox Wave" }),
    ]);
    const emptyPack = makePack("pack-2", "Empty Pack", []);

    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [filledPack, emptyPack],
        can_edit: false,
        can_repair: false,
      }),
    );

    await render();

    expect(findButton("New Pack")).toBeNull();
    expect(findButton("Add Emoji")).toBeNull();
    expect(findButton("Edit Pack")).toBeNull();
    expect(findButton("Delete")).toBeNull();
    expect(container.querySelector('button[aria-label="Edit :fox_wave:"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Delete :fox_wave:"]')).toBeNull();

    // Empty pack state stays solid border without Add Emoji button.
    expect(container.textContent).toContain("No emoji in this pack yet.");
    const emptyInterior = Array.from(container.querySelectorAll<HTMLElement>("div")).find(
      (element) => element.textContent?.trim() === "No emoji in this pack yet." && element.classList.contains("rounded-lg"),
    );
    expect(emptyInterior?.classList.contains("border-dashed")).toBe(false);

    // Favorite toggle and shortcode copy still work.
    const favoriteButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
      (button) => button.textContent?.trim() === "Favorite",
    );
    expect(favoriteButtons).toHaveLength(2);
    await act(async () => {
      favoriteButtons[0]!.click();
    });
    expect(profileBridgeMocks.addGlobalEmoticonPack).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "pack-1",
    );

    await act(async () => {
      getButton(":fox_wave:").click();
    });
    expect(clipboardMocks.writeClipboardText).toHaveBeenCalledExactlyOnceWith(":fox_wave:");
  });

  it("renders read-only empty packs state in an elevated card without SettingsFieldRow", async () => {
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [],
        can_edit: false,
        can_repair: false,
      }),
    );

    await render();

    const emptyState = Array.from(container.querySelectorAll<HTMLElement>("div")).find(
      (element) =>
        element.children.length === 0
        && element.textContent?.trim() === "This room does not expose any custom emoji packs.",
    );
    expect(emptyState).toBeDefined();
    expect(emptyState?.classList.contains("bg-card")).toBe(true);
    expect(emptyState?.classList.contains("bg-background/40")).toBe(false);
    expect(findButton("New Pack")).toBeNull();
  });

  it("uploads batch room emoji via the file bridge and rejects files larger than 8 MiB", async () => {
    const pack = makePack("pack-1", "Party Pack", [], EmoticonUsage.All);
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [pack],
        can_edit: true,
        can_repair: false,
      }),
    );

    await render();
    await act(async () => {
      getButton("Add Emoji").click();
    });

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const oversized = new File([new Uint8Array(8 * 1024 * 1024 + 1)], "too_big.gif", {
      type: "image/gif",
    });
    const valid = new File([new Uint8Array([1, 2, 3, 4])], "party_cat.png", {
      type: "image/png",
    });
    Object.defineProperty(fileInput, "files", { configurable: true, value: [oversized, valid] });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("8 MiB");
    const addEmojiButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
      (button) => button.textContent?.trim() === "Add Emoji",
    );
    const submitBatchButton = addEmojiButtons.at(-1);
    expect(submitBatchButton).toBeDefined();
    await act(async () => {
      submitBatchButton!.click();
    });

    expect(roomBridgeMocks.createRoomEmoticonFile).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "pack-1",
      "party_cat",
      EmoticonUsage.All,
      valid,
    );
    expect(roomBridgeMocks.createRoomEmoticon).not.toHaveBeenCalled();
  });

  it("renders space-scoped heading, description, and empty copy when scope is space", async () => {
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [],
        can_edit: true,
        can_repair: false,
      }),
    );

    await act(async () => {
      root.render(
        <RoomEmoticonsSettings
          room={{ client_id: "client-1", room_id: "!space:example.org" }}
          scope="space"
        />,
      );
    });

    const subheading = container.querySelector<HTMLElement>("[data-settings-subheading]");
    expect(subheading?.textContent).toBe("Space packs");
    expect(container.textContent).toContain(
      "Emoji and sticker packs stored in this Space are automatically inherited by all rooms inside it.",
    );
    expect(container.textContent).toContain("No space emoji packs yet.");
    expect(roomBridgeMocks.getRoomEmoticonState).toHaveBeenCalledWith(
      "client-1",
      "!space:example.org",
    );
  });

  it("renders space-scoped diagnostic warning copy when scope is space", async () => {
    const orphanMeta = {
      emoji_id: "te_orphan",
      pack_ref: { room_id: "!space:example.org", pack_state_key: "pack-1", image_key: "old_key" },
      shortcode: "old_key",
      deleted: false,
      sha256: "sha256:abc",
      mime: "image/png",
      width: 64,
      height: 64,
      created_at: 1,
      created_by: "@alice:example.org",
      original_url: "mxc://example.org/orphan",
    };
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [],
        can_edit: false,
        can_repair: true,
        missing_sidecars: [{ room_id: "!space:example.org", pack_state_key: "pack-1", image_key: "wave" }],
        orphaned_meta: [orphanMeta],
      }),
    );

    await act(async () => {
      root.render(
        <RoomEmoticonsSettings
          room={{ client_id: "client-1", room_id: "!space:example.org" }}
          scope="space"
        />,
      );
    });

    expect(container.textContent).toContain("1 space emoji needs repair information.");
    expect(container.textContent).toContain("using the space’s current packs.");
    expect(container.textContent).toContain("1 repair record no longer matches an emoji in this space.");
    expect(container.textContent).toContain("You have repair authority in this space");
  });

  it("shows opt-in legacy pack upgrade only for editable legacy formats, migrates, refreshes, and surfaces errors", async () => {
    const legacyV1 = makePack("legacy-v1", "Legacy V1", [], EmoticonUsage.All, "m.image_pack");
    const ponies = makePack("legacy-ponies", "Ponies Pack", [], EmoticonUsage.All, "im.ponies.room_emotes");
    const modern = makePack("modern", "Modern Pack", [], EmoticonUsage.All, "m.room.image_pack");
    const unknown = makePack("unknown", "Unknown Format", [], EmoticonUsage.All);

    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [legacyV1, ponies, modern, unknown],
        can_edit: true,
      }),
    );

    await render();

    // Only legacy packs show the upgrade notice.
    expect(container.textContent).toContain("Legacy pack format (m.image_pack) — Upgrade to Matrix v1.19");
    expect(container.textContent).toContain("Legacy pack format (im.ponies.room_emotes) — Upgrade to Matrix v1.19");
    expect(container.textContent).not.toContain("Legacy pack format (m.room.image_pack)");
    const upgradeButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
      (button) => button.textContent?.trim() === "Upgrade",
    );
    expect(upgradeButtons).toHaveLength(2);

    // Upgrade first legacy pack, verify disabled in-flight state, notification, and refresh.
    const notifySpy = vi.spyOn(sharedEmoticons, "notifyEmoticonPacksChanged");
    let resolveMigration!: () => void;
    roomBridgeMocks.migrateRoomEmoticonPack.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveMigration = resolve; }),
    );
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValueOnce(
      makeState({
        packs: [
          makePack("legacy-v1", "Legacy V1", [], EmoticonUsage.All, "m.room.image_pack"),
          ponies,
          modern,
          unknown,
        ],
        can_edit: true,
      }),
    );
    await act(async () => {
      upgradeButtons[0]!.click();
    });
    expect(roomBridgeMocks.migrateRoomEmoticonPack).toHaveBeenCalledExactlyOnceWith(
      "client-1",
      "!room:example.org",
      "legacy-v1",
    );
    expect(getButton("Upgrading…").disabled).toBe(true);
    expect(upgradeButtons[1]!.disabled).toBe(true);
    expect(notifySpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveMigration();
    });
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("Legacy pack format (m.image_pack)");
    expect(container.textContent).toContain("Legacy pack format (im.ponies.room_emotes)");
    notifySpy.mockRestore();

    // Surface errors when migration fails.
    roomBridgeMocks.migrateRoomEmoticonPack.mockRejectedValueOnce(new Error("Missing permission for m.room.image_pack"));
    const remainingUpgradeBtn = getButton("Upgrade");
    await act(async () => {
      remainingUpgradeBtn.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Missing permission for m.room.image_pack");
  });

  it("hides legacy pack upgrade controls in read-only mode", async () => {
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [makePack("legacy-v1", "Legacy V1", [], EmoticonUsage.All, "m.image_pack")],
        can_edit: false,
      }),
    );

    await render();

    expect(findButton("Upgrade")).toBeNull();
    expect(container.textContent).not.toContain("Legacy pack format");
  });

  it("preserves backend pack and emoticon order instead of re-sorting alphabetically", async () => {
    const zetaPack = makePack("zeta", "Zeta Pack", [
      makeEmoticon("z_second"),
      makeEmoticon("a_first"),
      makeEmoticon("m_middle"),
    ]);
    const alphaPack = makePack("alpha", "Alpha Pack", [
      makeEmoticon("b_one"),
    ]);

    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(
      makeState({
        packs: [zetaPack, alphaPack],
        can_edit: false,
      }),
    );

    await render();

    const text = container.textContent ?? "";
    expect(text.indexOf("Zeta Pack")).toBeLessThan(text.indexOf("Alpha Pack"));
    expect(text.indexOf(":z_second:")).toBeLessThan(text.indexOf(":a_first:"));
    expect(text.indexOf(":a_first:")).toBeLessThan(text.indexOf(":m_middle:"));
  });
});
