// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as profileBridge from "@/core/bridge/profile";
import * as roomBridge from "@/core/bridge/rooms";
import {
  EmoticonUsage,
  type AccountEmoticonState,
  type Emoticon,
  type EmoticonPack,
  type RoomEmoticonState,
  type SoundboardItem,
} from "@/core/types";
import {
  SOUNDBOARD_PRIVACY_DISCLOSURE_DEFAULT,
  SOUNDBOARD_PRIVACY_DISCLOSURE_ENCRYPTED,
  SoundboardUploadDialog,
} from "./soundboard-upload-dialog";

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
      { "data-testid": "soundboard-emoji-mart-mock" },
      createElement(
        "button",
        {
          type: "button",
          "data-pick-native-fire": "true",
          onClick: () => props.onEmojiSelect?.({ native: "🔥" }),
        },
        "Fire",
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

function makeTestEmoticon(shortcode: string, url: string): Emoticon {
  return {
    shortcode,
    url,
    display_name: shortcode,
    body: null,
    usage: EmoticonUsage.Inherit,
    image: {
      key: shortcode,
      url,
      display_name: shortcode,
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
  };
}

function makeTestEmoticonPack(name: string, emoticons: Emoticon[]): EmoticonPack {
  return {
    id: name,
    state_key: name,
    name,
    avatar_url: null,
    usage: EmoticonUsage.Emoji,
    emoticons,
    image_pack: {
      id: name,
      state_key: name,
      display_name: name,
      avatar_url: null,
      usage: EmoticonUsage.Emoji,
      images: emoticons.map((emoticon) => emoticon.image),
    },
  };
}

function makeRoomEmoticonState(packs: EmoticonPack[]): RoomEmoticonState {
  return {
    can_edit: false,
    can_repair: false,
    emoji_meta: [],
    emoji_repairs: [],
    image_packs: [],
    missing_sidecars: [],
    orphaned_meta: [],
    packs,
    repair_requests: [],
  };
}

function makeAccountEmoticonState(
  ownedPacks: EmoticonPack[] = [],
  globalPacks: EmoticonPack[] = [],
): AccountEmoticonState {
  return {
    can_create_pack: true,
    emoji_meta: [],
    emoji_repairs: [],
    global_packs: globalPacks.map((pack) => ({
      pack,
      pack_state_key: pack.state_key,
      room_id: "!global:example.org",
      room_name: "Global Room",
    })),
    owned_image_packs: [],
    owned_packs: ownedPacks,
    room_references: [],
  };
}

function makeExistingSoundItem(overrides: Partial<SoundboardItem> = {}): SoundboardItem {
  return {
    shortcode: "airhorn",
    url: "mxc://example.org/airhorn",
    body: "Airhorn",
    mimetype: "audio/ogg",
    size: 1024,
    duration_ms: 1200,
    emoji: "🎺",
    emoji_url: null,
    volume: 1,
    sha256: "base64:abc",
    has_encrypted_file: false,
    ...overrides,
  };
}

describe("SoundboardUploadDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    lastEmojiMartProps.current = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body
      .querySelectorAll("[role='dialog'], [data-radix-popper-content-wrapper]")
      .forEach((node) => node.remove());
    vi.restoreAllMocks();
  });

  it("displays the mandatory Matrix media privacy disclosure", async () => {
    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          packName="My Pack"
          onSubmit={async () => undefined}
        />,
      );
    });

    const notice = document.body.querySelector(
      '[data-slot="soundboard-privacy-notice"]',
    );
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain(
      SOUNDBOARD_PRIVACY_DISCLOSURE_DEFAULT,
    );
  });

  it("validates required audio and display name before calling onSubmit", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          packName="My Pack"
          onSubmit={onSubmit}
        />,
      );
    });

    const addBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Add Sound",
    );
    expect(addBtn).toBeDefined();

    await act(async () => {
      addBtn?.click();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "Display name must be between 2 and 32 characters",
    );
  });

  it("auto-slugifies shortcode continuously from display name until manually edited", async () => {
    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          packName="My Pack"
          onSubmit={async () => undefined}
        />,
      );
    });

    const inputs = Array.from(
      document.body.querySelectorAll<HTMLInputElement>(
        '[role="dialog"] input[type="text"], [role="dialog"] input:not([type])',
      ),
    );
    const displayNameInput = inputs[0];
    const shortcodeInput = inputs[1];
    expect(displayNameInput).toBeDefined();
    expect(shortcodeInput).toBeDefined();

    const setInputValue = (el: HTMLInputElement | undefined, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(el, val);
      el?.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      setInputValue(displayNameInput, "A");
    });
    expect(shortcodeInput?.value).toBe("a");

    await act(async () => {
      setInputValue(displayNameInput, "Air Horn Blast!");
    });
    expect(shortcodeInput?.value).toBe("air_horn_blast");

    await act(async () => {
      setInputValue(shortcodeInput, "custom_horn");
    });
    expect(shortcodeInput?.value).toBe("custom_horn");

    await act(async () => {
      setInputValue(displayNameInput, "Different Display Name");
    });
    expect(shortcodeInput?.value).toBe("custom_horn");
  });

  it("ignores stale async audio decode completions when a newer file is chosen", async () => {
    let resolveFirst!: (buf: AudioBuffer) => void;
    let resolveSecond!: (buf: AudioBuffer) => void;
    let callIndex = 0;

    const makeBuffer = (duration: number): AudioBuffer =>
      ({
        sampleRate: 1000,
        length: Math.round(duration * 1000),
        duration,
        numberOfChannels: 1,
        getChannelData: () => new Float32Array(Math.round(duration * 1000)).fill(0.2),
        copyFromChannel: () => undefined,
        copyToChannel: () => undefined,
      }) as unknown as AudioBuffer;

    class MockAudioContext {
      decodeAudioData() {
        callIndex += 1;
        if (callIndex === 1) {
          return new Promise<AudioBuffer>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return new Promise<AudioBuffer>((resolve) => {
          resolveSecond = resolve;
        });
      }
      close() {
        return Promise.resolve();
      }
    }

    vi.stubGlobal("AudioContext", MockAudioContext);

    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          packName="My Pack"
          onSubmit={async () => undefined}
        />,
      );
    });

    const fileInput = document.body.querySelector<HTMLInputElement>(
      '[role="dialog"] input[type="file"]',
    );
    expect(fileInput).not.toBeNull();

    const makeFile = (name: string) => {
      const f = new File([new Uint8Array([1, 2, 3, 4])], name, {
        type: "audio/ogg",
      });
      Object.defineProperty(f, "arrayBuffer", {
        value: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      });
      return f;
    };

    const selectFile = async (file: File) => {
      Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [file],
      });
      fileInput?.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    };

    await act(async () => {
      await selectFile(makeFile("first_slow.ogg"));
    });
    await act(async () => {
      await selectFile(makeFile("second_fast.ogg"));
    });

    await act(async () => {
      resolveSecond(makeBuffer(1.5));
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("second_fast.ogg");

    await act(async () => {
      resolveFirst(makeBuffer(3.0));
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("second_fast.ogg");
    expect(document.body.textContent).not.toContain("first_slow.ogg");

    vi.unstubAllGlobals();
  });

  it("rejects files exceeding 16 MiB and empty files before calling file.arrayBuffer()", async () => {
    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          packName="My Pack"
          onSubmit={async () => undefined}
        />,
      );
    });

    const fileInput = document.body.querySelector<HTMLInputElement>(
      '[role="dialog"] input[type="file"]',
    );
    expect(fileInput).not.toBeNull();

    const oversizedArrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const oversizedFile = new File([], "huge.wav", { type: "audio/wav" });
    Object.defineProperty(oversizedFile, "size", { value: 20 * 1024 * 1024 });
    Object.defineProperty(oversizedFile, "arrayBuffer", {
      value: oversizedArrayBuffer,
    });

    await act(async () => {
      Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [oversizedFile],
      });
      fileInput?.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    expect(oversizedArrayBuffer).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "16 MiB",
    );

    const emptyArrayBuffer = vi.fn(async () => new ArrayBuffer(0));
    const emptyFile = new File([], "empty.ogg", { type: "audio/ogg" });
    Object.defineProperty(emptyFile, "arrayBuffer", {
      value: emptyArrayBuffer,
    });

    await act(async () => {
      Object.defineProperty(fileInput, "files", {
        configurable: true,
        value: [emptyFile],
      });
      fileInput?.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    expect(emptyArrayBuffer).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "no playable audio",
    );
  });

  it("opens the shared floating emoji picker with room and account custom emoji and closes only the picker on Escape", async () => {
    const onOpenChange = vi.fn();
    const roomPack = makeTestEmoticonPack("Room Emotes", [
      makeTestEmoticon("blobcat", "mxc://room.example/blobcat"),
    ]);
    const ownedPack = makeTestEmoticonPack("My Pack", [
      makeTestEmoticon("blobcat", "mxc://account.example/blobcat-shadowed"),
      makeTestEmoticon("party", "mxc://account.example/party"),
    ]);
    const globalPack = makeTestEmoticonPack("Global Pack", [
      makeTestEmoticon("wave", "mxc://global.example/wave"),
    ]);

    vi.spyOn(roomBridge, "getRoomEmoticonState").mockResolvedValue(
      makeRoomEmoticonState([roomPack]),
    );
    vi.spyOn(profileBridge, "getAccountEmoticonState").mockResolvedValue(
      makeAccountEmoticonState([ownedPack], [globalPack]),
    );

    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={onOpenChange}
          mode="edit"
          clientId="work"
          roomId="!voice:example.org"
          packName="My Pack"
          initialItem={makeExistingSoundItem({ emoji: "🎺", emoji_url: null })}
          onSubmit={async () => undefined}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const uploadDialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(uploadDialog).not.toBeNull();
    expect(document.body.querySelector("[data-emoji-picker-root]")).toBeNull();

    const triggerBtn = uploadDialog?.querySelector<HTMLButtonElement>(
      "[data-emoji-picker-button]",
    );
    expect(triggerBtn).not.toBeNull();

    await act(async () => {
      triggerBtn?.click();
    });

    const pickerRoot = document.body.querySelector<HTMLElement>("[data-emoji-picker-root]");
    expect(pickerRoot).not.toBeNull();
    expect(uploadDialog?.contains(pickerRoot)).toBe(false);

    const customCategories = lastEmojiMartProps.current?.custom ?? [];
    expect(customCategories.map((category) => category.name)).toEqual([
      "Room Emotes",
      "My Pack",
      "Global Pack",
    ]);
    expect(customCategories[0]?.emojis.map((emoji) => emoji.id)).toEqual(["room-blobcat"]);
    expect(customCategories[1]?.emojis.map((emoji) => emoji.id)).toEqual(["room-party"]);
    expect(customCategories[2]?.emojis.map((emoji) => emoji.id)).toEqual(["room-wave"]);

    const roomPreviewUrl = new URL(customCategories[0]!.emojis[0]!.skins[0]!.src);
    expect(roomPreviewUrl.searchParams.get("source")).toBe("mxc://room.example/blobcat");

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });

    expect(document.body.querySelector("[data-emoji-picker-root]")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("submits custom emojiUrl and clears previous unicode emoji when switching to a custom emoji", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const roomPack = makeTestEmoticonPack("Room Emotes", [
      makeTestEmoticon("blobcat", "mxc://room.example/blobcat"),
    ]);

    vi.spyOn(roomBridge, "getRoomEmoticonState").mockResolvedValue(
      makeRoomEmoticonState([roomPack]),
    );
    vi.spyOn(profileBridge, "getAccountEmoticonState").mockResolvedValue(
      makeAccountEmoticonState(),
    );

    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="edit"
          clientId="work"
          roomId="!voice:example.org"
          packName="My Pack"
          initialItem={makeExistingSoundItem({ emoji: "🎺", emoji_url: null })}
          onSubmit={onSubmit}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const triggerBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-emoji-picker-button]",
    );
    await act(async () => {
      triggerBtn?.click();
    });

    const customOption = document.body.querySelector<HTMLButtonElement>(
      '[data-pick-custom-id="room-blobcat"]',
    );
    expect(customOption).not.toBeNull();
    await act(async () => {
      customOption?.click();
    });

    expect(document.body.querySelector("[data-emoji-picker-root]")).toBeNull();
    const selectedChip = document.body.querySelector(
      '[data-slot="soundboard-selected-custom-emoji"]',
    );
    expect(selectedChip?.textContent).toContain(":blobcat:");
    const selectedImg = selectedChip?.querySelector<HTMLImageElement>("img");
    expect(selectedImg).not.toBeNull();
    expect(new URL(selectedImg!.src).searchParams.get("source")).toBe(
      "mxc://room.example/blobcat",
    );

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Save",
    );
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn?.click();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        emoji: null,
        clearEmoji: true,
        emojiUrl: "mxc://room.example/blobcat",
        clearEmojiUrl: false,
      }),
    );
  });

  it("clears an existing custom emojiUrl when switching to a native emoji or clearing", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const roomPack = makeTestEmoticonPack("Room Emotes", [
      makeTestEmoticon("blobcat", "mxc://room.example/blobcat"),
    ]);

    vi.spyOn(roomBridge, "getRoomEmoticonState").mockResolvedValue(
      makeRoomEmoticonState([roomPack]),
    );
    vi.spyOn(profileBridge, "getAccountEmoticonState").mockResolvedValue(
      makeAccountEmoticonState(),
    );

    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="edit"
          clientId="work"
          roomId="!voice:example.org"
          packName="My Pack"
          initialItem={makeExistingSoundItem({
            emoji: null,
            emoji_url: "mxc://room.example/blobcat",
          })}
          onSubmit={onSubmit}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      document.body.querySelector('[data-slot="soundboard-selected-custom-emoji"]')
        ?.textContent,
    ).toContain(":blobcat:");

    const triggerBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-emoji-picker-button]",
    );
    await act(async () => {
      triggerBtn?.click();
    });

    const fireBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-pick-native-fire]",
    );
    await act(async () => {
      fireBtn?.click();
    });

    expect(
      document.body.querySelector('[data-slot="soundboard-selected-custom-emoji"]'),
    ).toBeNull();

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Save",
    );
    await act(async () => {
      saveBtn?.click();
    });

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        emoji: "🔥",
        clearEmoji: false,
        emojiUrl: null,
        clearEmojiUrl: true,
      }),
    );

    const clearBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear emoji"]',
    );
    expect(clearBtn).not.toBeNull();
    await act(async () => {
      clearBtn?.click();
    });
    await act(async () => {
      saveBtn?.click();
    });

    expect(onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        emoji: null,
        clearEmoji: false,
        emojiUrl: null,
        clearEmojiUrl: true,
      }),
    );
  });

  it("shows the Encrypt audio (room-only) switch only in E2EE room packs, updates privacy disclosure, and disables toggling in edit mode until replacement audio is chosen", async () => {
    // 1. Personal scope or non-E2EE room hides the switch.
    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          scope="personal"
          isEncryptedRoom
          packName="Personal Pack"
          onSubmit={async () => undefined}
        />,
      );
    });
    expect(
      document.body.querySelector('[data-slot="soundboard-encrypt-audio-control"]'),
    ).toBeNull();

    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          scope="room"
          isEncryptedRoom={false}
          packName="Public Room Pack"
          onSubmit={async () => undefined}
        />,
      );
    });
    expect(
      document.body.querySelector('[data-slot="soundboard-encrypt-audio-control"]'),
    ).toBeNull();

    // 2. E2EE room pack shows switch defaulting to off, and toggling updates privacy disclosure.
    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          scope="room"
          isEncryptedRoom
          packName="E2EE Room Pack"
          onSubmit={async () => undefined}
        />,
      );
    });
    const control = document.body.querySelector(
      '[data-slot="soundboard-encrypt-audio-control"]',
    );
    expect(control).not.toBeNull();
    const switchBtn = control?.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(switchBtn).not.toBeNull();
    expect(switchBtn?.getAttribute("aria-checked")).toBe("false");
    expect(switchBtn?.disabled).toBe(false);
    expect(
      document.body.querySelector('[data-slot="soundboard-privacy-notice"]')?.textContent,
    ).toContain(SOUNDBOARD_PRIVACY_DISCLOSURE_DEFAULT);

    await act(async () => {
      switchBtn?.click();
    });
    expect(switchBtn?.getAttribute("aria-checked")).toBe("true");
    expect(
      document.body.querySelector('[data-slot="soundboard-privacy-notice"]')?.textContent,
    ).toContain(SOUNDBOARD_PRIVACY_DISCLOSURE_ENCRYPTED);

    // 3. Edit mode on an encrypted clip disables toggling without a replacement file.
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="edit"
          scope="room"
          isEncryptedRoom
          packName="E2EE Room Pack"
          initialItem={makeExistingSoundItem({ has_encrypted_file: true })}
          onSubmit={onSubmit}
        />,
      );
    });
    const editSwitch = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-encrypt-audio-control"] [role="switch"]',
    );
    expect(editSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(editSwitch?.disabled).toBe(true);

    const saveBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Save",
    );
    await act(async () => {
      saveBtn?.click();
    });
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        encryptAudio: null,
      }),
    );
  });

  it("matches the emoji picker and clear button heights to the adjacent input fields", async () => {
    await act(async () => {
      root.render(
        <SoundboardUploadDialog
          open
          onOpenChange={() => undefined}
          mode="create"
          packName="My Pack"
          onSubmit={async () => undefined}
        />,
      );
    });

    const emojiInput = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="🔊"]',
    );
    const triggerBtn = document.body.querySelector<HTMLButtonElement>(
      "[data-emoji-picker-button]",
    );
    expect(emojiInput).not.toBeNull();
    expect(triggerBtn).not.toBeNull();
    expect(emojiInput?.className).toContain("h-9");
    expect(triggerBtn?.className).toContain("h-9");
    expect(triggerBtn?.className).not.toContain("h-8");

    // Pick a quick emoji so the clear button appears and verify its height matches too.
    const presetBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "🔥",
    );
    await act(async () => {
      presetBtn?.click();
    });

    const clearBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear emoji"]',
    );
    expect(clearBtn).not.toBeNull();
    expect(clearBtn?.className).toContain("h-9");
  });
});
