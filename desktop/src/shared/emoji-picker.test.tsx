// @vitest-environment happy-dom

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { EmoticonUsage, type Emoticon, type EmoticonPack } from "@/core/types";
import { applyResolvedThemeToDocument, resolveTheme } from "@/features/theming";
import {
  EmojiPicker,
  FloatingEmojiPickerPopover,
  type EmojiPickerSelection,
} from "./emoji-picker";
import {
  buildEffectiveEmoticonEntries,
  filterEffectiveEmojiEntries,
  selectPortableEmoticonMxcUrl,
  type EffectiveEmoticonEntry,
} from "./emoticons";

interface MockEmojiMartProps {
  data?: unknown;
  set?: string;
  locale?: string;
  custom?: Array<{
    id: string;
    name: string;
    emojis: Array<{ id: string; skins: Array<{ src: string }> }>;
  }>;
  theme?: string;
  onEmojiSelect?: (selection: { native?: string; id?: string }) => void;
}

const lastPickerProps: { current: MockEmojiMartProps | null } = { current: null };

vi.mock("@emoji-mart/data", () => ({ default: {} }));
vi.mock("@emoji-mart/react", () => ({
  default: (props: MockEmojiMartProps) => {
    lastPickerProps.current = props;
    return createElement(
      "div",
      { "data-testid": "emoji-mart-mock" },
      createElement(
        "button",
        {
          type: "button",
          "data-pick-native": "true",
          onClick: () => props.onEmojiSelect?.({ native: "🔥" }),
        },
        "Pick native",
      ),
      createElement(
        "button",
        {
          type: "button",
          "data-pick-custom": "true",
          onClick: () => props.onEmojiSelect?.({ id: "room-blobcat" }),
        },
        "Pick custom",
      ),
    );
  },
}));

function makeEmoticon(
  overrides: Partial<Emoticon> & Pick<Emoticon, "shortcode" | "url">,
): Emoticon {
  return {
    display_name: null,
    body: null,
    usage: EmoticonUsage.Inherit,
    ...overrides,
    image: overrides.image ?? {
      key: overrides.shortcode,
      url: overrides.url,
      display_name: overrides.display_name ?? null,
      body: overrides.body ?? null,
    },
    emoji_id: overrides.emoji_id ?? null,
    pack_ref: overrides.pack_ref ?? null,
    sha256: overrides.sha256 ?? null,
    mime: overrides.mime ?? null,
    width: overrides.width ?? null,
    height: overrides.height ?? null,
    repair_url: overrides.repair_url ?? null,
    repair_mirrors: overrides.repair_mirrors ?? [],
    local_url: overrides.local_url ?? null,
    has_local_verified_copy: overrides.has_local_verified_copy ?? false,
    last_fetch_failed_at: overrides.last_fetch_failed_at ?? null,
    last_validated_at: overrides.last_validated_at ?? null,
    last_validated_url: overrides.last_validated_url ?? null,
    last_request_opened_at: overrides.last_request_opened_at ?? null,
    last_request_claimed_at: overrides.last_request_claimed_at ?? null,
    last_repair_published_at: overrides.last_repair_published_at ?? null,
    bad_candidate_urls: overrides.bad_candidate_urls ?? [],
    bad_publishers: overrides.bad_publishers ?? [],
    missing_sidecar: overrides.missing_sidecar ?? false,
  };
}

function makePack(
  id: string,
  emoticons: Emoticon[],
  usage: EmoticonUsage = EmoticonUsage.Emoji,
): EmoticonPack {
  return {
    id,
    state_key: id,
    name: id,
    avatar_url: null,
    usage,
    emoticons,
    image_pack: {
      id,
      state_key: id,
      display_name: id,
      avatar_url: null,
      usage,
      images: emoticons.map((emoticon) => emoticon.image),
    },
  };
}

describe("EmojiPicker and FloatingEmojiPickerPopover", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    lastPickerProps.current = null;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body
      .querySelectorAll("[data-radix-popper-content-wrapper]")
      .forEach((node) => node.remove());
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-preset");
    document.documentElement.removeAttribute("style");
  });

  it("selects portable mxc:// URLs preferring healthy original URLs over bad or non-mxc URLs", () => {
    const healthy = makeEmoticon({
      shortcode: "blobcat",
      url: "mxc://example.org/static",
      image: {
        key: "blobcat",
        url: "mxc://example.org/animated",
        display_name: null,
        body: null,
      },
      local_url: "tungstn-emoji-cache://work/blobcat",
    });
    expect(selectPortableEmoticonMxcUrl(healthy)).toBe("mxc://example.org/animated");

    const repaired = makeEmoticon({
      shortcode: "repaired",
      url: "mxc://example.org/dead",
      repair_url: "mxc://example.org/fixed",
      bad_candidate_urls: ["mxc://example.org/dead"],
    });
    expect(selectPortableEmoticonMxcUrl(repaired)).toBe("mxc://example.org/fixed");

    const localOnly = makeEmoticon({
      shortcode: "local",
      url: "file:///tmp/local.webp",
    });
    expect(selectPortableEmoticonMxcUrl(localOnly)).toBeNull();
  });

  it("returns structured native and custom selections and isolates wheel scroll bubbling", async () => {
    const roomPack = makePack("Room Pack", [
      makeEmoticon({
        shortcode: "blobcat",
        url: "mxc://room/blobcat",
        display_name: "Blobcat",
      }),
    ]);
    const entries = filterEffectiveEmojiEntries(buildEffectiveEmoticonEntries([roomPack], []));
    const onSelect = vi.fn<(value: string, selection: EmojiPickerSelection) => void>();
    const parentWheelSpy = vi.fn();
    container.addEventListener("wheel", parentWheelSpy);

    await act(async () => {
      root.render(
        <EmojiPicker clientId="work" entries={entries} onSelect={onSelect} />,
      );
    });

    const pickerRoot = container.querySelector<HTMLElement>("[data-emoji-picker-root]");
    expect(pickerRoot).not.toBeNull();

    pickerRoot?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 20 }));
    expect(parentWheelSpy).not.toHaveBeenCalled();

    const customButton = container.querySelector<HTMLButtonElement>("[data-pick-custom]");
    await act(async () => {
      customButton?.click();
    });
    expect(onSelect).toHaveBeenLastCalledWith(
      ":blobcat:",
      expect.objectContaining({
        kind: "custom",
        value: ":blobcat:",
        shortcode: "blobcat",
        mxcUrl: "mxc://room/blobcat",
      }),
    );

    const nativeButton = container.querySelector<HTMLButtonElement>("[data-pick-native]");
    await act(async () => {
      nativeButton?.click();
    });
    expect(onSelect).toHaveBeenLastCalledWith("🔥", {
      kind: "native",
      value: "🔥",
    });
  });

  it("portals FloatingEmojiPickerPopover outside its host container and closes on Escape", async () => {
    const onSelect = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <FloatingEmojiPickerPopover
          open={open}
          onOpenChange={setOpen}
          clientId="work"
          entries={[]}
          onSelect={(value, selection) => {
            onSelect(value, selection);
            setOpen(false);
          }}
          trigger={
            <Button type="button" data-emoji-picker-button>
              Choose emoji
            </Button>
          }
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-emoji-picker-button]");
    expect(trigger).not.toBeNull();
    expect(document.body.querySelector("[data-emoji-picker-root]")).toBeNull();

    await act(async () => {
      trigger?.click();
    });

    const pickerRoot = document.body.querySelector("[data-emoji-picker-root]");
    expect(pickerRoot).not.toBeNull();
    expect(container.contains(pickerRoot)).toBe(false);

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(document.body.querySelector("[data-emoji-picker-root]")).toBeNull();
  });

  it("uses base app popover styling and reacts live to theme polarity changes", async () => {
    const darkTheme = resolveTheme({
      presetId: "amethyst",
      polarity: "dark",
      useSystemColors: false,
    });
    applyResolvedThemeToDocument(darkTheme, document.documentElement);

    await act(async () => {
      root.render(
        <EmojiPicker clientId="work" entries={[]} onSelect={vi.fn()} />,
      );
    });

    const pickerRoot = container.querySelector<HTMLElement>("[data-emoji-picker-root]");
    expect(pickerRoot?.className).toContain("bg-popover");
    expect(pickerRoot?.className).toContain("text-popover-foreground");
    expect(lastPickerProps.current?.theme).toBe("dark");
    expect(lastPickerProps.current?.data).toBeDefined();
    expect(lastPickerProps.current?.set).toBe("native");
    expect(lastPickerProps.current?.locale).toBe("en");

    const lightTheme = resolveTheme({
      presetId: "amethyst",
      polarity: "light",
      useSystemColors: false,
    });
    await act(async () => {
      applyResolvedThemeToDocument(lightTheme, document.documentElement);
    });

    expect(lastPickerProps.current?.theme).toBe("light");
  });

  it("disambiguates duplicate shortcodes across packs and resolves each to its own entry", async () => {
    const roomEmote = makeEmoticon({
      shortcode: "blobcat",
      url: "mxc://room/blobcat",
      display_name: "Room Blobcat",
    });
    const spaceEmote = makeEmoticon({
      shortcode: "blobcat",
      url: "mxc://space/blobcat",
      display_name: "Space Blobcat",
    });
    const accountEmote = makeEmoticon({
      shortcode: "blobcat",
      url: "mxc://account/blobcat",
      display_name: "Account Blobcat",
    });
    const roomPack = makePack("Room Pack", [roomEmote]);
    const spacePack = { ...makePack("space-empty-name", [spaceEmote]), name: "" };
    const accountPack = makePack("Account Pack", [accountEmote]);

    const entries: EffectiveEmoticonEntry[] = [
      { pack: roomPack, emoticon: roomEmote, usage: EmoticonUsage.Emoji, source: "room" },
      { pack: spacePack, emoticon: spaceEmote, usage: EmoticonUsage.Emoji, source: "space" },
      { pack: accountPack, emoticon: accountEmote, usage: EmoticonUsage.Emoji, source: "account" },
    ];
    const onSelect = vi.fn<(value: string, selection: EmojiPickerSelection) => void>();

    await act(async () => {
      root.render(<EmojiPicker clientId="work" entries={entries} onSelect={onSelect} />);
    });

    const categories = lastPickerProps.current?.custom ?? [];
    expect(categories.map((cat) => cat.name)).toEqual(["Room Pack", "Space", "Account Pack"]);

    const ids = categories.flatMap((cat) => cat.emojis.map((emoji) => emoji.id));
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    // Winning occurrence keeps legacy room-<shortcode> ID.
    expect(ids[0]).toBe("room-blobcat");

    await act(async () => {
      lastPickerProps.current?.onEmojiSelect?.({ id: ids[0] });
    });
    expect(onSelect).toHaveBeenLastCalledWith(
      ":blobcat:",
      expect.objectContaining({
        kind: "custom",
        value: ":blobcat:",
        shortcode: "blobcat",
        mxcUrl: "mxc://room/blobcat",
      }),
    );

    await act(async () => {
      lastPickerProps.current?.onEmojiSelect?.({ id: ids[1] });
    });
    expect(onSelect).toHaveBeenLastCalledWith(
      ":blobcat:",
      expect.objectContaining({
        kind: "custom",
        value: ":blobcat:",
        shortcode: "blobcat",
        mxcUrl: "mxc://space/blobcat",
      }),
    );

    await act(async () => {
      lastPickerProps.current?.onEmojiSelect?.({ id: ids[2] });
    });
    expect(onSelect).toHaveBeenLastCalledWith(
      ":blobcat:",
      expect.objectContaining({
        kind: "custom",
        value: ":blobcat:",
        shortcode: "blobcat",
        mxcUrl: "mxc://account/blobcat",
      }),
    );
  });

  it("keeps distinct ancestor spaces sharing the same state_key in separate categories", async () => {
    const emoteA = makeEmoticon({ shortcode: "alpha", url: "mxc://space-a/alpha" });
    const emoteB = makeEmoticon({ shortcode: "beta", url: "mxc://space-b/beta" });
    const packA = makePack("default", [emoteA]);
    packA.name = "Space Emojis";
    const packB = makePack("default", [emoteB]);
    packB.name = "Space Emojis";

    const entries: EffectiveEmoticonEntry[] = [
      { pack: packA, emoticon: emoteA, usage: EmoticonUsage.Emoji, source: "space", sourceRoomId: "!space-a:example.org" },
      { pack: packB, emoticon: emoteB, usage: EmoticonUsage.Emoji, source: "space", sourceRoomId: "!space-b:example.org" },
    ];

    await act(async () => {
      root.render(<EmojiPicker clientId="work" entries={entries} onSelect={vi.fn()} />);
    });

    const categories = lastPickerProps.current?.custom ?? [];
    expect(categories).toHaveLength(2);
    expect(new Set(categories.map((cat) => cat.id)).size).toBe(2);
    expect(categories[0]?.emojis.map((emoji) => emoji.id)).toEqual(["room-alpha"]);
    expect(categories[1]?.emojis.map((emoji) => emoji.id)).toEqual(["room-beta"]);
  });

  it("preserves backend pack and emoji order in custom categories", async () => {
    const zetaPack = makePack("Zeta Pack", [
      makeEmoticon({ shortcode: "z_last", url: "mxc://room/z" }),
      makeEmoticon({ shortcode: "a_first", url: "mxc://room/a" }),
    ]);
    const alphaPack = makePack("Alpha Pack", [
      makeEmoticon({ shortcode: "m_mid", url: "mxc://room/m" }),
    ]);
    const entries = filterEffectiveEmojiEntries(
      buildEffectiveEmoticonEntries([zetaPack, alphaPack], []),
    );

    await act(async () => {
      root.render(<EmojiPicker clientId="work" entries={entries} onSelect={vi.fn()} />);
    });

    expect(lastPickerProps.current?.custom?.map((category) => category.name)).toEqual([
      "Zeta Pack",
      "Alpha Pack",
    ]);
    expect(
      lastPickerProps.current?.custom?.[0]?.emojis.map((emoji) => emoji.id),
    ).toEqual(["room-z_last", "room-a_first"]);
  });
});
