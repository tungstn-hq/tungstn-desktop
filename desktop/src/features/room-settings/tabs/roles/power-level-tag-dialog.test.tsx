// @vitest-environment happy-dom

import { Profiler, act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ROLE_QUICK_COLOR_PRESETS } from "@/components/ui/color-picker";
import {
  EmoticonUsage,
  type AccountEmoticonState,
  type Emoticon,
  type EmoticonPack,
  type PowerLevelTag,
  type PowerLevelTagInput,
  type RoomEmoticonState,
} from "@/core/types";
import { readableUsernameColors } from "@/features/profile";
import { powerLevelTagBadgeStyle } from "@/features/room-members";
import { resetEmoticonPacksCache } from "@/shared/emoticon-packs-store";
import {
  DeletePowerLevelTagDialog,
  PowerLevelTagDialog,
  type PowerLevelTagDialogProps,
} from "./power-level-tag-dialog";

interface MockEmojiMartProps {
  custom?: Array<{
    id: string;
    name: string;
    emojis: Array<{ id: string; name: string; skins: Array<{ src: string }> }>;
  }>;
  onEmojiSelect?: (selection: { native?: string; id?: string }) => void;
}

const lastEmojiMartProps: { current: MockEmojiMartProps | null } = { current: null };

vi.mock("@emoji-mart/data", () => ({ default: {} }));
vi.mock("@emoji-mart/react", () => ({
  default: (props: MockEmojiMartProps) => {
    lastEmojiMartProps.current = props;
    return createElement(
      "div",
      { "data-testid": "role-emoji-mart-mock" },
      createElement(
        "button",
        {
          type: "button",
          "data-pick-native-shield": "true",
          onClick: () => props.onEmojiSelect?.({ native: "🛡️" }),
        },
        "Shield",
      ),
      ...(props.custom ?? []).flatMap((category) =>
        category.emojis.map((emoji) =>
          createElement(
            "button",
            {
              key: `${category.id}:${emoji.id}`,
              type: "button",
              "data-pick-custom-id": emoji.id,
              onClick: () => props.onEmojiSelect?.({ id: emoji.id }),
            },
            emoji.name,
          ),
        ),
      ),
    );
  },
}));

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomEmoticonState: vi.fn(),
  uploadPowerLevelTagIconFile: vi.fn(),
}));
const profileBridgeMocks = vi.hoisted(() => ({ getAccountEmoticonState: vi.fn() }));
const uploadFileMocks = vi.hoisted(() => ({
  discardUploadGrant: vi.fn(),
  openUploadPicker: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomEmoticonState: (...args: unknown[]) => roomBridgeMocks.getRoomEmoticonState(...args),
  uploadPowerLevelTagIconFile: (...args: unknown[]) =>
    roomBridgeMocks.uploadPowerLevelTagIconFile(...args),
}));
vi.mock("@/core/bridge/profile", () => ({
  getAccountEmoticonState: (...args: unknown[]) =>
    profileBridgeMocks.getAccountEmoticonState(...args),
}));
vi.mock("@/core/platform/upload-files", () => ({
  discardUploadGrant: (...args: unknown[]) => uploadFileMocks.discardUploadGrant(...args),
  openUploadPicker: (...args: unknown[]) => uploadFileMocks.openUploadPicker(...args),
}));

function makeEmoticon(shortcode: string, url: string, overrides: Partial<Emoticon> = {}): Emoticon {
  return {
    shortcode, url, display_name: shortcode, body: null, usage: EmoticonUsage.Inherit,
    image: { key: shortcode, url, display_name: shortcode, body: null },
    emoji_id: null, pack_ref: null, sha256: null, mime: "image/webp", width: 128, height: 128,
    repair_url: null, repair_mirrors: [], local_url: null, has_local_verified_copy: false,
    last_fetch_failed_at: null, last_validated_at: null, last_validated_url: null,
    last_request_opened_at: null, last_request_claimed_at: null, last_repair_published_at: null,
    bad_candidate_urls: [], bad_publishers: [], missing_sidecar: false, ...overrides,
  };
}

function makePack(name: string, emoticons: Emoticon[]): EmoticonPack {
  return {
    id: name, state_key: name, name, avatar_url: null, usage: EmoticonUsage.Emoji, emoticons,
    image_pack: {
      id: name, state_key: name, display_name: name, avatar_url: null,
      usage: EmoticonUsage.Emoji, images: emoticons.map((e) => e.image),
    },
  };
}

function makeRoomEmoticonState(packs: EmoticonPack[]): RoomEmoticonState {
  return {
    can_edit: false, can_repair: false, emoji_meta: [], emoji_repairs: [], image_packs: [],
    missing_sidecars: [], orphaned_meta: [], packs, repair_requests: [],
  };
}

function makeAccountEmoticonState(ownedPacks: EmoticonPack[] = []): AccountEmoticonState {
  return {
    can_create_pack: true, emoji_meta: [], emoji_repairs: [], global_packs: [],
    owned_image_packs: [], owned_packs: ownedPacks, room_references: [],
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
}

function mockRect(element: Element, rect: Partial<DOMRect>) {
  const left = rect.left ?? 0;
  const top = rect.top ?? 0;
  const width = rect.width ?? 240;
  const height = rect.height ?? 148;
  return vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
    x: left, y: top, left, top, width, height, right: left + width, bottom: top + height,
    toJSON: () => ({}),
  });
}

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  init: PointerEventInit = {},
) {
  const event = new PointerEvent(type, {
    bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, ...init,
  });
  target.dispatchEvent(event);
  return event;
}

function dispatchKeyDown(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

function findButton(label: string, scope: ParentNode = document.body): HTMLButtonElement | null {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
    (btn) => (btn.getAttribute("aria-label") || btn.textContent)?.trim() === label,
  ) ?? null;
}

describe("PowerLevelTagDialog & DeletePowerLevelTagDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetEmoticonPacksCache();
    lastEmojiMartProps.current = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    roomBridgeMocks.getRoomEmoticonState.mockReset().mockResolvedValue(makeRoomEmoticonState([]));
    roomBridgeMocks.uploadPowerLevelTagIconFile
      .mockReset()
      .mockResolvedValue("mxc://example.org/uploaded-role-icon");
    profileBridgeMocks.getAccountEmoticonState
      .mockReset()
      .mockResolvedValue(makeAccountEmoticonState());
    uploadFileMocks.discardUploadGrant.mockReset();
    uploadFileMocks.openUploadPicker.mockReset();
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    resetEmoticonPacksCache();
    document.body
      .querySelectorAll("[role='dialog'], [data-radix-popper-content-wrapper]")
      .forEach((node) => node.remove());
  });

  async function renderDialog(overrides: Partial<PowerLevelTagDialogProps> = {}) {
    const props: PowerLevelTagDialogProps = {
      open: true,
      clientId: "client-1",
      roomId: "!room:example.org",
      editingTag: null,
      initialLevel: null,
      existingLevels: [100],
      suggestedLevels: [100, 50, 25, 0],
      resolveReturnFocus: () => null,
      onOpenChange: vi.fn(),
      onSubmit: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
    await act(async () => { root.render(<PowerLevelTagDialog {...props} />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    return props;
  }

  it("renders the canonical Tungstn shell, uniform h-9 controls, Enter-to-submit, StatusPanel errors, and aligned delete dialog", async () => {
    const onSubmit = vi
      .fn<(originalLevel: number | null, nextTag: PowerLevelTagInput) => Promise<void>>()
      .mockRejectedValueOnce(new Error("Homeserver unavailable"))
      .mockResolvedValueOnce(undefined);
    const onOpenChange = vi.fn();

    await renderDialog({ initialLevel: 25, onSubmit, onOpenChange });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    expect(dialog.className).toContain("max-w-md");
    expect(dialog.className).toContain("p-0");
    expect(dialog.querySelector("h2")?.textContent).toBe("Add role");
    expect(dialog.textContent).toContain(
      "Customize how a power level appears in chat and the member list. Permissions stay unchanged.",
    );

    const form = dialog.querySelector("form")!;
    expect((form.lastElementChild as HTMLElement).className).toContain("border-t");

    const nameInput = dialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!;
    const levelInput = dialog.querySelector<HTMLInputElement>("input[type='number']")!;
    const hexInput = dialog.querySelector<HTMLInputElement>("input[placeholder='#30A46C']")!;
    const colorTrigger = dialog.querySelector<HTMLButtonElement>("[data-slot='color-picker-trigger']")!;
    const emojiTrigger = dialog.querySelector<HTMLButtonElement>("[data-slot='role-emoji-trigger']")!;
    const uploadBtn = dialog.querySelector<HTMLButtonElement>("[data-slot='role-icon-upload']")!;
    const cancelBtn = findButton("Cancel", dialog)!;
    const saveBtn = findButton("Save", dialog)!;
    for (const control of [nameInput, levelInput, hexInput, colorTrigger, emojiTrigger, uploadBtn, cancelBtn, saveBtn]) {
      expect(control.className).toContain("h-9");
    }

    expect(dialog.querySelector("[data-slot='role-name-counter']")).toBeNull();
    await act(async () => { setInputValue(nameInput, "A".repeat(48)); });
    expect(dialog.querySelector("[data-slot='role-name-counter']")?.textContent).toBe("48/64");
    await act(async () => { setInputValue(nameInput, "Helper"); });
    expect(dialog.querySelector("[data-slot='role-name-counter']")).toBeNull();

    const blurSpy = vi.spyOn(levelInput, "blur");
    levelInput.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
    expect(blurSpy).toHaveBeenCalledTimes(1);

    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const statusPanel = dialog.querySelector<HTMLElement>("[data-slot='status-panel']");
    expect(statusPanel?.getAttribute("role")).toBe("alert");
    expect(statusPanel?.textContent).toContain("Homeserver unavailable");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    const editTag: PowerLevelTag = { level: 25, name: "Helper", color: "#30A46C", icon: null };
    await renderDialog({ editingTag: editTag });
    expect(document.body.querySelector("[role='dialog'] h2")?.textContent).toBe("Edit role");

    function DeleteHarness() {
      const [tag, setTag] = useState<PowerLevelTag | null>(editTag);
      return (
        <>
          <button type="button" data-testid="delete-return-focus">Delete trigger</button>
          <DeletePowerLevelTagDialog
            tag={tag}
            pending={false}
            resolveReturnFocus={() => container.querySelector<HTMLButtonElement>("[data-testid='delete-return-focus']")}
            onOpenChange={(next) => { if (!next) setTag(null); }}
            onConfirm={vi.fn().mockResolvedValue(undefined)}
          />
        </>
      );
    }

    await act(async () => { root.render(<DeleteHarness />); });
    const delDialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    expect(delDialog.className).toContain("max-w-md");
    expect(delDialog.className).toContain("p-0");
    expect(delDialog.querySelector("div.border-t")).not.toBeNull();
    expect(findButton("Cancel", delDialog)?.className).toContain("h-9");
    expect(findButton("Remove name", delDialog)?.className).toContain("h-9");

    await act(async () => { findButton("Cancel", delDialog)!.click(); });
    await vi.waitFor(() => {
      expect(document.body.querySelector("[role='dialog']")).toBeNull();
      expect(document.activeElement).toBe(container.querySelector("[data-testid='delete-return-focus']"));
    });
  });

  it("updates RolePreviewStrip live and drags ColorPickerPopover at 120fps with zero dialog re-renders", async () => {
    let rafQueue: Array<{ id: number; callback: FrameRequestCallback }> = [];
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      const id = nextRafId++;
      rafQueue.push({ id, callback: cb });
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      rafQueue = rafQueue.filter((entry) => entry.id !== id);
    });
    const flushRaf = () => {
      for (const entry of rafQueue.splice(0, rafQueue.length)) entry.callback(performance.now());
    };

    try {
      let dialogCommitCount = 0;
      const chatBackgrounds = ["#18181B"];
      await act(async () => {
        root.render(
          <Profiler id="role-dialog" onRender={() => { dialogCommitCount += 1; }}>
            <PowerLevelTagDialog
              open
              clientId="client-1"
              roomId="!room:example.org"
              editingTag={null}
              initialLevel={25}
              existingLevels={[100]}
              suggestedLevels={[50, 25, 0]}
              chatBackgrounds={chatBackgrounds}
              resolveReturnFocus={() => null}
              onOpenChange={vi.fn()}
              onSubmit={vi.fn().mockResolvedValue(undefined)}
            />
          </Profiler>,
        );
      });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
      const preview = dialog.querySelector<HTMLDivElement>("[data-slot='role-preview']")!;
      const previewBadge = preview.querySelector<HTMLElement>("[data-slot='role-preview-badge']")!;
      const nameInput = dialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!;
      const colorTrigger = dialog.querySelector<HTMLButtonElement>("[data-slot='color-picker-trigger']")!;

      expect(preview.textContent).toContain("Chat");
      expect(preview.textContent).toContain("Badge");
      expect(preview.textContent).toContain("Username");
      expect(previewBadge.textContent).toBe("Role name");
      expect(preview.style.getPropertyValue("--preview-name-color")).toBe("");
      expect(colorTrigger.querySelector("[data-slot='color-picker-trigger-empty']")).not.toBeNull();
      expect(colorTrigger.querySelector("[data-slot='color-picker-trigger-swatch']")).toBeNull();

      await act(async () => { setInputValue(nameInput, "Regulars"); });
      expect(previewBadge.textContent).toBe("Regulars");

      await act(async () => { colorTrigger.click(); });
      const svPlane = document.body.querySelector<HTMLDivElement>("[data-slot='color-picker-sv']")!;
      mockRect(svPlane, { left: 0, top: 0, width: 200, height: 100 });

      const commitsBeforeDrag = dialogCommitCount;
      dispatchPointer(svPlane, "pointerdown", { clientX: 100, clientY: 50, pointerId: 1 });
      dispatchPointer(svPlane, "pointermove", { clientX: 160, clientY: 20, pointerId: 1 });
      dispatchPointer(svPlane, "pointermove", { clientX: 200, clientY: 0, pointerId: 1 });
      flushRaf();

      expect(dialogCommitCount).toBe(commitsBeforeDrag);
      expect(preview.style.getPropertyValue("--preview-name-color")).toMatch(/^#[0-9A-F]{6}$/);
      expect(preview.style.getPropertyValue("--preview-badge-bg")).toMatch(/^#[0-9A-F]{6}$/);
      expect(["#FFFFFF", "#111111"]).toContain(preview.style.getPropertyValue("--preview-badge-fg"));

      await act(async () => { dispatchPointer(svPlane, "pointerup", { pointerId: 1 }); });

      const hexInput = dialog.querySelector<HTMLInputElement>("input[placeholder='#30A46C']")!;
      const committedHex = hexInput.value;
      const expectedBadge = powerLevelTagBadgeStyle(committedHex)!;
      const expectedName = readableUsernameColors([committedHex], chatBackgrounds)?.[0];
      expect(preview.style.getPropertyValue("--preview-name-color")).toBe(expectedName);
      expect(preview.style.getPropertyValue("--preview-badge-bg")).toBe(expectedBadge.backgroundColor);
      expect(preview.style.getPropertyValue("--preview-badge-fg")).toBe(expectedBadge.color);

      // Escape mid-drag reverts preview CSS vars back to previous committed color without committing
      dispatchPointer(svPlane, "pointerdown", { clientX: 20, clientY: 80, pointerId: 2 });
      expect(preview.style.getPropertyValue("--preview-badge-bg")).not.toBe(expectedBadge.backgroundColor);
      await act(async () => { dispatchKeyDown(svPlane, "Escape"); });
      expect(document.body.querySelector("[data-slot='color-picker-popover']")).toBeNull();
      expect(hexInput.value).toBe(committedHex);
      expect(preview.style.getPropertyValue("--preview-name-color")).toBe(expectedName);
      expect(preview.style.getPropertyValue("--preview-badge-bg")).toBe(expectedBadge.backgroundColor);
      expect(preview.style.getPropertyValue("--preview-badge-fg")).toBe(expectedBadge.color);

      await act(async () => {
        dialog.querySelector<HTMLButtonElement>("[data-slot='role-color-clear']")!.click();
      });
      expect(hexInput.value).toBe("");
      expect(preview.style.getPropertyValue("--preview-name-color")).toBe("");
      expect(preview.style.getPropertyValue("--preview-badge-bg")).toBe("");
      expect(preview.style.getPropertyValue("--preview-badge-fg")).toBe("");
      expect(dialog.querySelector("[data-slot='role-color-clear']")).toBeNull();
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("shows quick-fill untagged level chips (max 4) and inline duplicate/invalid level errors", async () => {
    await renderDialog({ existingLevels: [100], suggestedLevels: [100, 75, 50, 25, 10, 0] });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    const chips = Array.from(dialog.querySelectorAll<HTMLButtonElement>("[data-slot='role-level-chip']"));
    expect(chips.map((c) => c.textContent?.trim())).toEqual(["75", "50 · Mod", "25", "10"]);

    const levelInput = dialog.querySelector<HTMLInputElement>("input[type='number']")!;
    await act(async () => { chips[1]!.click(); });
    expect(levelInput.value).toBe("50");
    expect(chips[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(chips[1]!.className).toContain("bg-secondary");

    await act(async () => { setInputValue(levelInput, "100"); });
    expect(levelInput.getAttribute("aria-invalid")).toBe("true");
    const errId = levelInput.getAttribute("aria-describedby")!;
    expect(dialog.querySelector(`#${CSS.escape(errId)}`)?.textContent).toContain(
      "Level 100 already has a role name.",
    );
    expect(findButton("Save", dialog)!.disabled).toBe(true);

    await renderDialog({ existingLevels: [], suggestedLevels: [100, 50, 0] });
    const standardChips = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>("[data-slot='role-level-chip']"),
    );
    expect(standardChips.map((c) => c.textContent?.trim())).toEqual([
      "100 · Admin", "50 · Mod", "0 · Default",
    ]);
  });

  it("supports quick-pick dots, forgiving hex paste/shorthand, invalid inline error, and conditional contrast footerNote", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ initialLevel: 25, chatBackgrounds: ["#18181B"], onSubmit });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    const nameInput = dialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!;
    const hexInput = dialog.querySelector<HTMLInputElement>("input[placeholder='#30A46C']")!;
    const quickDots = Array.from(dialog.querySelectorAll<HTMLButtonElement>("[data-slot='role-quick-color']"));
    expect(quickDots).toHaveLength(ROLE_QUICK_COLOR_PRESETS.length);
    expect(quickDots[3]?.getAttribute("aria-label")).toBe("Emerald (#30A46C)");

    await act(async () => { quickDots[3]!.click(); });
    expect(hexInput.value).toBe("#30A46C");
    expect(quickDots[3]!.getAttribute("aria-pressed")).toBe("true");
    expect(quickDots[3]!.querySelector("svg")).not.toBeNull();

    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", { value: { getData: () => "   3b82f6   " } });
    await act(async () => { hexInput.dispatchEvent(pasteEvent); });
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(hexInput.value).toBe("#3B82F6");

    await act(async () => { setInputValue(nameInput, "Helper"); setInputValue(hexInput, "#f0a"); });
    await act(async () => { dispatchKeyDown(hexInput, "Enter"); });
    expect(hexInput.value).toBe("#FF00AA");
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => { hexInput.focus(); setInputValue(hexInput, "0f8"); });
    await act(async () => { hexInput.blur(); });
    expect(hexInput.value).toBe("#00FF88");

    await act(async () => { setInputValue(hexInput, "#12"); });
    expect(hexInput.getAttribute("aria-invalid")).toBe("true");
    const errId = hexInput.getAttribute("aria-describedby")!;
    expect(dialog.querySelector(`#${CSS.escape(errId)}`)?.textContent).toBe(
      "Enter a 6-digit hex color, such as #30A46C.",
    );
    expect(findButton("Save", dialog)!.disabled).toBe(true);

    // Conditional contrast footerNote: hidden for #FFFFFF on #18181B, shown for low-contrast #111144
    await act(async () => { setInputValue(hexInput, "#FFFFFF"); });
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>("[data-slot='color-picker-trigger']")!.click();
    });
    expect(document.body.querySelector("[data-slot='color-picker-footer-note']")).toBeNull();

    await act(async () => { setInputValue(hexInput, "#111144"); });
    expect(document.body.querySelector("[data-slot='color-picker-footer-note']")?.textContent).toBe(
      "Chat usernames auto-adjust slightly for contrast.",
    );
  });

  it("portals FloatingEmojiPickerPopover with room/account custom emojis, saves native & custom icons, reverse-matches on edit, and supports drag-and-drop upload", async () => {
    const roomPack = makePack("Room Emotes", [
      makeEmoticon("blobcat", "mxc://room.example/blobcat", { width: 96, height: 96, mime: "image/webp" }),
      makeEmoticon("localonly", "file:///tmp/not-portable.png"),
    ]);
    const accountPack = makePack("My Pack", [
      makeEmoticon("party", "mxc://account.example/party", { width: 64, height: 64, mime: "image/gif" }),
    ]);
    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue(makeRoomEmoticonState([roomPack]));
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue(makeAccountEmoticonState([accountPack]));

    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await renderDialog({ initialLevel: 25, onSubmit });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    expect(findButton("None", dialog)).toBeNull();
    expect(findButton("Emoji", dialog)).toBeNull();
    expect(findButton("Image", dialog)).toBeNull();

    await act(async () => {
      setInputValue(dialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!, "Helper");
    });

    const emojiTrigger = dialog.querySelector<HTMLButtonElement>("[data-slot='role-emoji-trigger']")!;
    expect(emojiTrigger.textContent?.trim()).toBe("Choose emoji");
    await act(async () => { emojiTrigger.click(); });

    const pickerRoot = document.body.querySelector<HTMLElement>("[data-emoji-picker-root]");
    expect(pickerRoot).not.toBeNull();
    expect(dialog.contains(pickerRoot)).toBe(false);
    expect(lastEmojiMartProps.current?.custom?.map((c) => c.name)).toEqual(["Room Emotes", "My Pack"]);
    expect(lastEmojiMartProps.current?.custom?.[0]?.emojis.map((e) => e.id)).toEqual(["room-blobcat"]);

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-pick-custom-id="room-blobcat"]')!.click();
    });
    expect(document.body.querySelector("[data-emoji-picker-root]")).toBeNull();
    expect(emojiTrigger.textContent).toContain(":blobcat:");
    expect(emojiTrigger.className).toContain("bg-secondary");

    await act(async () => { findButton("Save", dialog)!.click(); });
    expect(onSubmit).toHaveBeenLastCalledWith(null, {
      level: 25,
      name: "Helper",
      color: null,
      icon: {
        kind: "image",
        mxc: "mxc://room.example/blobcat",
        width: 96,
        height: 96,
        mimetype: "image/webp",
      },
    });

    // Edit mode reverse-matches saved custom emoji mxc back to :blobcat:
    await renderDialog({
      editingTag: {
        level: 25,
        name: "Helper",
        color: null,
        icon: { kind: "image", mxc: "mxc://room.example/blobcat", width: 96, height: 96, mimetype: "image/webp" },
      },
      onSubmit,
    });
    const editDialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    const editEmojiTrigger = editDialog.querySelector<HTMLButtonElement>("[data-slot='role-emoji-trigger']")!;
    const editUploadBtn = editDialog.querySelector<HTMLButtonElement>("[data-slot='role-icon-upload']")!;
    expect(editEmojiTrigger.textContent).toContain(":blobcat:");
    expect(editEmojiTrigger.className).toContain("bg-secondary");
    expect(editUploadBtn.textContent?.trim()).toBe("Upload image");

    await act(async () => { editEmojiTrigger.click(); });
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>("[data-pick-native-shield]")!.click();
    });
    expect(editEmojiTrigger.textContent).toContain("Change emoji");
    await act(async () => { findButton("Save", editDialog)!.click(); });
    expect(onSubmit).toHaveBeenLastCalledWith(25, {
      level: 25, name: "Helper", color: null, icon: { kind: "emoji", value: "🛡️" },
    });

    // Oversized drag-and-drop calls discardUploadGrant, preserves prior icon, shows StatusPanel error
    const hugeFile = new File([new Uint8Array(1)], "huge.png", { type: "image/png" });
    Object.defineProperty(hugeFile, "size", { value: 8 * 1024 * 1024 + 1 });
    const hugeDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(hugeDrop, "dataTransfer", { value: { files: [hugeFile] } });
    await act(async () => { editUploadBtn.dispatchEvent(hugeDrop); });
    expect(uploadFileMocks.discardUploadGrant).toHaveBeenCalledWith(hugeFile);
    expect(editDialog.querySelector("[data-slot='status-panel']")?.textContent).toContain(
      "Role icon images cannot exceed 8 MiB.",
    );
    expect(editEmojiTrigger.textContent).toContain("Change emoji");

    // Valid drag-and-drop highlights ring, uploads image, switches Upload button to "Replace image"
    const dragOver = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(dragOver, "dataTransfer", { value: { dropEffect: "none" } });
    await act(async () => { editUploadBtn.dispatchEvent(dragOver); });
    expect(editUploadBtn.className).toContain("ring-primary");

    const validFile = new File([new Uint8Array([137, 80, 78, 71])], "badge.png", { type: "image/png" });
    const validDrop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(validDrop, "dataTransfer", { value: { files: [validFile] } });
    await act(async () => { editUploadBtn.dispatchEvent(validDrop); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.uploadPowerLevelTagIconFile).toHaveBeenCalledWith(
        "client-1", "!room:example.org", validFile,
      );
    });
    expect(editUploadBtn.textContent).toContain("Replace image");
    expect(editUploadBtn.className).toContain("bg-secondary");
    expect(editEmojiTrigger.textContent?.trim()).toBe("Choose emoji");

    await act(async () => {
      editDialog.querySelector<HTMLButtonElement>("[data-slot='role-icon-clear']")!.click();
    });
    expect(editUploadBtn.textContent?.trim()).toBe("Upload image");
    expect(editEmojiTrigger.textContent?.trim()).toBe("Choose emoji");
    expect(editDialog.querySelector("[data-slot='role-icon-clear']")).toBeNull();
  });

  it("enforces mutual exclusion between Color & Emoji popovers, isolates Escape, guards busy state, and restores focus", async () => {
    let resolveSave!: () => void;
    const onSubmit = vi.fn().mockImplementation(
      () => new Promise<void>((resolve) => { resolveSave = resolve; }),
    );

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" data-testid="return-focus-target">Return focus</button>
          <PowerLevelTagDialog
            open={open}
            clientId="client-1"
            roomId="!room:example.org"
            editingTag={null}
            initialLevel={25}
            existingLevels={[100]}
            suggestedLevels={[50, 25, 0]}
            resolveReturnFocus={() => container.querySelector<HTMLButtonElement>("[data-testid='return-focus-target']")}
            onOpenChange={setOpen}
            onSubmit={onSubmit}
          />
        </>
      );
    }

    await act(async () => { root.render(<Harness />); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    const colorTrigger = dialog.querySelector<HTMLButtonElement>("[data-slot='color-picker-trigger']")!;
    const emojiTrigger = dialog.querySelector<HTMLButtonElement>("[data-slot='role-emoji-trigger']")!;

    await act(async () => { colorTrigger.click(); });
    expect(document.body.querySelector("[data-slot='color-picker-popover']")).not.toBeNull();
    const svPlane = document.body.querySelector<HTMLElement>("[data-slot='color-picker-sv']")!;
    await act(async () => { svPlane.focus(); dispatchKeyDown(svPlane, "Escape"); });
    expect(document.body.querySelector("[data-slot='color-picker-popover']")).toBeNull();
    expect(document.body.querySelector("[role='dialog']")).not.toBeNull();

    await act(async () => { emojiTrigger.click(); });
    expect(document.body.querySelector("[data-emoji-picker-root]")).not.toBeNull();
    await act(async () => { dispatchKeyDown(document, "Escape"); });
    expect(document.body.querySelector("[data-emoji-picker-root]")).toBeNull();
    expect(document.body.querySelector("[role='dialog']")).not.toBeNull();

    await act(async () => { colorTrigger.click(); });
    expect(document.body.querySelector("[data-slot='color-picker-popover']")).not.toBeNull();
    await act(async () => { emojiTrigger.click(); });
    expect(document.body.querySelector("[data-slot='color-picker-popover']")).toBeNull();
    expect(document.body.querySelector("[data-emoji-picker-root]")).not.toBeNull();
    await act(async () => { colorTrigger.click(); });
    expect(document.body.querySelector("[data-emoji-picker-root]")).toBeNull();
    expect(document.body.querySelector("[data-slot='color-picker-popover']")).not.toBeNull();

    await act(async () => {
      setInputValue(dialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!, "Helper");
    });
    await act(async () => {
      dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector("[data-slot='color-picker-popover']")).toBeNull();
    expect(findButton("Saving...", dialog)?.disabled).toBe(true);
    await act(async () => { dispatchKeyDown(document, "Escape"); });
    expect(document.body.querySelector("[role='dialog']")).not.toBeNull();

    await act(async () => { resolveSave(); await Promise.resolve(); });
    await vi.waitFor(() => {
      expect(document.body.querySelector("[role='dialog']")).toBeNull();
      expect(document.activeElement).toBe(container.querySelector("[data-testid='return-focus-target']"));
    });
  });

  it("does not subscribe to useUsernameViewerPolicy when closed or when chatBackgrounds is provided, and ignores stale in-flight uploads", async () => {
    // 1. Minimal matchMedia stub without addEventListener must not throw when dialog is closed
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: () => ({ matches: true }),
    });
    try {
      await renderDialog({ open: false });
      expect(document.body.querySelector("[role='dialog']")).toBeNull();
      // Also safe when open with explicit chatBackgrounds prop
      await renderDialog({ open: true, chatBackgrounds: ["#18181B"] });
      expect(document.body.querySelector("[role='dialog']")).not.toBeNull();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }

    // 2. Stale in-flight upload settling after switching editingTag must not overwrite new tag icon or error
    let resolveStaleUpload!: (mxc: string) => void;
    let rejectStaleUpload!: (err: Error) => void;
    roomBridgeMocks.uploadPowerLevelTagIconFile
      .mockImplementationOnce(() => new Promise<string>((resolve) => { resolveStaleUpload = resolve; }))
      .mockImplementationOnce(() => new Promise<string>((_resolve, reject) => { rejectStaleUpload = reject; }));

    const tagA: PowerLevelTag = { level: 50, name: "Mod", color: null, icon: null };
    const tagB: PowerLevelTag = { level: 25, name: "Helper", color: null, icon: { kind: "emoji", value: "⭐" } };

    await renderDialog({ editingTag: tagA, chatBackgrounds: ["#18181B"] });
    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    const fileA = new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" });
    const dropA = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropA, "dataTransfer", { value: { files: [fileA] } });
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>("[data-slot='role-icon-upload']")!.dispatchEvent(dropA);
    });
    expect(dialog.querySelector("[data-slot='role-icon-upload']")?.textContent).toContain("Uploading...");

    // Switch to tagB while upload A is still in flight, then settle stale upload A
    await renderDialog({ editingTag: tagB, chatBackgrounds: ["#18181B"] });
    await act(async () => {
      resolveStaleUpload("mxc://example.org/stale-a");
      await Promise.resolve();
    });
    const dialogB = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    expect(dialogB.querySelector("[data-slot='role-emoji-trigger']")?.textContent).toContain("Change emoji");
    expect(dialogB.querySelector("[data-slot='role-icon-upload']")?.textContent).toContain("Upload image");

    // Start upload B, then switch back to tagA and reject stale upload B -> discards grant, no error shown on tagA
    const fileB = new File([new Uint8Array([137, 80, 78, 71])], "b.png", { type: "image/png" });
    const dropB = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(dropB, "dataTransfer", { value: { files: [fileB] } });
    await act(async () => {
      dialogB.querySelector<HTMLButtonElement>("[data-slot='role-icon-upload']")!.dispatchEvent(dropB);
    });
    await renderDialog({ editingTag: tagA, chatBackgrounds: ["#18181B"] });
    await act(async () => {
      rejectStaleUpload(new Error("Stale upload failure"));
      await Promise.resolve();
    });
    expect(uploadFileMocks.discardUploadGrant).toHaveBeenCalledWith(fileB);
    expect(document.body.querySelector("[data-slot='status-panel']")).toBeNull();
  });

  it("rejects SVG, text, and 0-byte role icon drops while accepting extension-matched empty-MIME rasters", async () => {
    await renderDialog({ initialLevel: 25, chatBackgrounds: ["#18181B"] });
    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
    const uploadBtn = dialog.querySelector<HTMLButtonElement>("[data-slot='role-icon-upload']")!;

    const dropFile = async (file: File) => {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
      await act(async () => { uploadBtn.dispatchEvent(event); });
    };

    const rejectedFiles = [
      new File(["<svg/>"], "badge.svg", { type: "image/svg+xml" }),
      new File(["hello"], "notes.txt", { type: "text/plain" }),
      new File([], "empty.png", { type: "image/png" }),
      new File(["<svg/>"], "no-mime.svg", { type: "" }),
    ];

    for (const badFile of rejectedFiles) {
      uploadFileMocks.discardUploadGrant.mockClear();
      await dropFile(badFile);
      expect(roomBridgeMocks.uploadPowerLevelTagIconFile).not.toHaveBeenCalled();
      expect(uploadFileMocks.discardUploadGrant).toHaveBeenCalledWith(badFile);
      expect(dialog.querySelector("[data-slot='status-panel']")?.textContent).toContain(
        "Role icons must be PNG, JPEG, WebP, GIF, BMP, or TIFF images.",
      );
    }

    const emptyMimePng = new File([new Uint8Array([137, 80, 78, 71])], "BADGE.PNG", { type: "" });
    await dropFile(emptyMimePng);
    await vi.waitFor(() => {
      expect(roomBridgeMocks.uploadPowerLevelTagIconFile).toHaveBeenCalledWith(
        "client-1", "!room:example.org", emptyMimePng,
      );
    });
    expect(dialog.querySelector("[data-slot='status-panel']")).toBeNull();
  });
});
