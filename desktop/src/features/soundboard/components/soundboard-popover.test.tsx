// @vitest-environment happy-dom

import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  type CSSProperties,
  type ReactElement,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type {
  AccountSoundboardState,
  RoomSoundboardPolicy,
  RoomSoundboardState,
  SoundboardPickerCatalog,
} from "@/core/types";
import { soundboardAudioEngine } from "../audio/soundboard-audio-engine";
import { useSoundboardAudioPreferenceStore } from "../state/soundboard-audio-preferences";
import {
  soundboardRoomStateKey,
  useSoundboardStore,
} from "../state/soundboard-store";
import { SoundboardPopover } from "./soundboard-popover";
import type { SoundboardUploadDialogProps } from "./soundboard-upload-dialog";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const vlistHarness = vi.hoisted(() => ({
  scrollToIndex: vi.fn(),
  findItemIndex: vi.fn((_offset: number) => 0),
  onScroll: null as ((offset: number) => void) | null,
  scrollSize: 600,
  viewportSize: 336,
  scrollOffset: 0,
  reset() {
    this.scrollToIndex.mockReset();
    this.findItemIndex.mockReset().mockImplementation(() => 0);
    this.onScroll = null;
    this.scrollSize = 600;
    this.viewportSize = 336;
    this.scrollOffset = 0;
  },
}));

interface MockVListProps {
  children?: (item: unknown, index: number) => ReactElement;
  className?: string;
  data?: ArrayLike<unknown>;
  style?: CSSProperties;
  onScroll?: (offset: number) => void;
  role?: string;
  "aria-label"?: string;
  "data-scroll-instant"?: string;
}

vi.mock("virtua", () => ({
  VList: forwardRef<unknown, MockVListProps>(function MockVList(
    {
      children,
      className,
      data,
      style,
      onScroll,
      role,
      "aria-label": ariaLabel,
      "data-scroll-instant": scrollInstant,
    },
    ref,
  ) {
    vlistHarness.onScroll = onScroll ?? null;
    useImperativeHandle(ref, () => ({
      get scrollOffset() {
        return vlistHarness.scrollOffset;
      },
      get scrollSize() {
        return vlistHarness.scrollSize;
      },
      get viewportSize() {
        return vlistHarness.viewportSize;
      },
      findItemIndex: (offset: number) => vlistHarness.findItemIndex(offset),
      scrollToIndex: (index: number, opts?: unknown) =>
        vlistHarness.scrollToIndex(index, opts),
      scrollTo: vi.fn(),
      scrollBy: vi.fn(),
      getItemOffset: vi.fn(() => 0),
      getItemSize: vi.fn(() => 48),
      cache: {},
    }));
    return createElement(
      "div",
      {
        className,
        role,
        style,
        "aria-label": ariaLabel,
        "data-testid": "soundboard-vlist",
        "data-scroll-instant": scrollInstant,
      },
      Array.from(data ?? []).map((item, index) =>
        createElement(
          "div",
          { key: (item as { key?: string })?.key ?? index },
          children ? children(item, index) : null,
        ),
      ),
    );
  }),
}));

vi.mock("./soundboard-upload-dialog", () => ({
  SoundboardUploadDialog: ({
    open,
    onSubmit,
  }: SoundboardUploadDialogProps) =>
    open ? (
      <Button
        type="button"
        data-testid="mock-upload-submit"
        onClick={() => {
          void onSubmit({
            shortcode: "new_horn",
            body: "New Horn",
            audioBytes: [1, 2, 3, 4],
            emoji: "📣",
            clearEmoji: false,
            emojiUrl: null,
            clearEmojiUrl: false,
            volume: 1.0,
            durationMs: 900,
            encryptAudio: false,
          });
        }}
      >
        Mock Submit Upload
      </Button>
    ) : null,
}));

const CLIENT_ID = "client-1";
const ROOM_ID = "!voice:example.org";
const SPACE_ID = "!space:example.org";
const STANDALONE_ROOM_ID = "!standalone:example.org";

function makeDefaultCatalog(): SoundboardPickerCatalog {
  return {
    room_id: ROOM_ID,
    sections: [
      {
        id: `space:${SPACE_ID}`,
        kind: "space",
        display_name: "Arcade Space",
        avatar_url: null,
        source_id: SPACE_ID,
        room_kind: "space",
        is_active_context: true,
        is_encrypted: false,
        sounds: [],
        rooms: [
          {
            room_id: ROOM_ID,
            display_name: "Voice Lounge",
            avatar_url: null,
            room_kind: "voice",
            is_active_room: true,
            is_encrypted: false,
            sounds: [
              {
                room_id: ROOM_ID,
                pack_key: "default",
                pack_display_name: "Room Pack",
                scope: "room",
                is_external: false,
                item: {
                  shortcode: "airhorn",
                  body: "Airhorn",
                  url: "mxc://example.org/airhorn",
                  emoji: "🎺",
                  emoji_url: null,
                  volume: 1.0,
                  sha256: "sha-airhorn",
                  duration_ms: 1200,
                  size: 12000,
                  mimetype: "audio/ogg",
                  has_encrypted_file: false,
                },
              },
              {
                room_id: ROOM_ID,
                pack_key: "default",
                pack_display_name: "Room Pack",
                scope: "room",
                is_external: false,
                item: {
                  shortcode: "rimshot",
                  body: "Rimshot",
                  url: "mxc://example.org/rimshot",
                  emoji: "🥁",
                  emoji_url: null,
                  volume: 0.8,
                  sha256: "sha-rimshot",
                  duration_ms: 1500,
                  size: 14000,
                  mimetype: "audio/ogg",
                  has_encrypted_file: false,
                },
              },
            ],
          },
        ],
      },
      {
        id: `room:${STANDALONE_ROOM_ID}`,
        kind: "room",
        display_name: "Standalone Tavern",
        avatar_url: null,
        source_id: STANDALONE_ROOM_ID,
        room_kind: "text",
        is_active_context: false,
        is_encrypted: false,
        rooms: [],
        sounds: [
          {
            room_id: STANDALONE_ROOM_ID,
            pack_key: "tavern",
            pack_display_name: "Tavern Pack",
            scope: "room",
            is_external: true,
            item: {
              shortcode: "bell",
              body: "Tavern Bell",
              url: "mxc://example.org/bell",
              emoji: "🔔",
              emoji_url: null,
              volume: 0.9,
              sha256: "sha-bell",
              duration_ms: 1100,
              size: 10000,
              mimetype: "audio/ogg",
              has_encrypted_file: false,
            },
          },
        ],
      },
      {
        id: "personal",
        kind: "personal",
        display_name: "Personal",
        avatar_url: null,
        source_id: null,
        room_kind: null,
        is_active_context: false,
        is_encrypted: false,
        rooms: [],
        sounds: [
          {
            room_id: "!vault:example.org",
            pack_key: "personal",
            pack_display_name: "My Sounds",
            scope: "personal",
            is_external: true,
            item: {
              shortcode: "applause",
              body: "Applause",
              url: "mxc://example.org/applause",
              emoji: "👏",
              emoji_url: null,
              volume: 0.9,
              sha256: "sha-applause",
              duration_ms: 2100,
              size: 20000,
              mimetype: "audio/ogg",
              has_encrypted_file: false,
            },
          },
        ],
      },
      {
        id: "built_in:tungstn",
        kind: "built_in",
        display_name: "Tungstn",
        avatar_url: null,
        source_id: null,
        room_kind: null,
        is_active_context: false,
        is_encrypted: false,
        rooms: [],
        sounds: [
          {
            room_id: "!builtin:tungstn.invalid",
            pack_key: "tungstn",
            pack_display_name: "Tungstn",
            scope: "built_in",
            is_external: true,
            item: {
              shortcode: "quack",
              body: "Quack",
              url: "mxc://builtin.tungstn.invalid/quack",
              emoji: "🦆",
              emoji_url: null,
              volume: 1.0,
              sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
              duration_ms: 276,
              size: 4298,
              mimetype: "audio/ogg",
              has_encrypted_file: false,
            },
          },
        ],
      },
    ],
  };
}

function seedSoundboardStates(
  policyOverrides: Partial<RoomSoundboardPolicy> = {},
  catalogOverride?: SoundboardPickerCatalog,
) {
  const policy: RoomSoundboardPolicy = {
    enabled: true,
    allow_external_sounds: true,
    play_power_level: 0,
    version: 1,
    ...policyOverrides,
  };
  const roomState: RoomSoundboardState = {
    room_id: ROOM_ID,
    is_encrypted_room: false,
    can_edit: true,
    can_edit_policy: true,
    policy,
    packs: [
      {
        room_id: ROOM_ID,
        pack_key: "default",
        display_name: "Room Pack",
        attribution: null,
        avatar_url: null,
        can_edit: true,
        raw_content_bytes: 512,
        scope: "room",
        sounds: [
          {
            shortcode: "airhorn",
            body: "Airhorn",
            url: "mxc://example.org/airhorn",
            emoji: "🎺",
            emoji_url: null,
            volume: 1.0,
            sha256: "sha-airhorn",
            duration_ms: 1200,
            size: 12000,
            mimetype: "audio/ogg",
            has_encrypted_file: false,
          },
          {
            shortcode: "rimshot",
            body: "Rimshot",
            url: "mxc://example.org/rimshot",
            emoji: "🥁",
            emoji_url: null,
            volume: 0.8,
            sha256: "sha-rimshot",
            duration_ms: 1500,
            size: 14000,
            mimetype: "audio/ogg",
            has_encrypted_file: false,
          },
        ],
      },
    ],
    parent_space_packs: [],
  };

  const accountState: AccountSoundboardState = {
    vault_status: "ready",
    default_vault_room_id: "!vault:example.org",
    vault_room_ids: ["!vault:example.org"],
    missing_vault_room_ids: [],
    personal_packs: [
      {
        room_id: "!vault:example.org",
        pack_key: "personal",
        display_name: "My Sounds",
        attribution: null,
        avatar_url: null,
        can_edit: true,
        raw_content_bytes: 300,
        scope: "personal",
        sounds: [
          {
            shortcode: "applause",
            body: "Applause",
            url: "mxc://example.org/applause",
            emoji: "👏",
            emoji_url: null,
            volume: 0.9,
            sha256: "sha-applause",
            duration_ms: 2100,
            size: 20000,
            mimetype: "audio/ogg",
            has_encrypted_file: false,
          },
        ],
      },
    ],
    subscribed_packs: [],
    subscribed_refs: [],
    preferences: {
      favorites: [
        {
          room_id: ROOM_ID,
          pack_key: "default",
          shortcode: "airhorn",
        },
      ],
      room_entrances: {},
      version: 1,
    },
  };

  const catalog = catalogOverride ?? makeDefaultCatalog();
  const loadPickerCatalog = vi.fn().mockResolvedValue(catalog);
  const key = soundboardRoomStateKey(CLIENT_ID, ROOM_ID);

  useSoundboardStore.setState({
    accountStateByClient: { [CLIENT_ID]: accountState },
    roomStateByKey: { [key]: roomState },
    pickerCatalogByKey: { [key]: catalog },
    loadPickerCatalog,
  });

  return { catalog, loadPickerCatalog };
}

function setInputValue(input: HTMLInputElement | null, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input?.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("SoundboardPopover", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vlistHarness.reset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useSoundboardStore.getState().reset();
    useSoundboardAudioPreferenceStore.setState({
      masterVolume: 80,
      isMuted: false,
      mutedSendersByAccount: {},
      legacyCompatFallbackEnabled: false,
    });
    vi.spyOn(soundboardAudioEngine, "predecode").mockResolvedValue(true);
    vi.spyOn(soundboardAudioEngine, "previewSound").mockResolvedValue({
      status: "playing",
    });
    vi.spyOn(soundboardAudioEngine, "stopPreview").mockImplementation(
      () => undefined,
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body
      .querySelectorAll("[data-radix-popper-content-wrapper]")
      .forEach((node) => node.remove());
    vi.restoreAllMocks();
    useSoundboardStore.getState().reset();
  });

  it("renders no tabs, virtualized 3-column grid with data-scroll-instant, Space/room/standalone/Default sections, and hover-only tile controls with zero nested buttons", async () => {
    const { loadPickerCatalog } = seedSoundboardStates();
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });

    // Zero tabs in the redesigned picker.
    expect(document.body.querySelectorAll('[role="tab"]')).toHaveLength(0);

    // Refreshes catalog on open while showing cached catalog immediately.
    expect(loadPickerCatalog).toHaveBeenCalledWith(CLIENT_ID, ROOM_ID, {
      force: true,
    });

    // VList carries data-scroll-instant so global smooth scroll never fights virtua.
    const vlist = document.body.querySelector('[data-testid="soundboard-vlist"]');
    expect(vlist).not.toBeNull();
    expect(vlist?.hasAttribute("data-scroll-instant")).toBe(true);

    // 3-column grid rows.
    const gridRows = Array.from(
      document.body.querySelectorAll('[data-slot="soundboard-grid-row"]'),
    );
    expect(gridRows.length).toBeGreaterThan(0);
    for (const row of gridRows) {
      expect(row.className).toContain("grid-cols-3");
    }

    // Section headings: Favorites top -> Space -> Standalone room -> Personal -> Default bottom.
    const sectionHeadings = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-slot="soundboard-section-heading"]',
      ),
    );
    expect(
      sectionHeadings.map((el) => el.getAttribute("data-section-kind")),
    ).toEqual(["favorites", "space", "room", "personal", "built_in"]);

    // Child room sub-heading rendered inside Space section.
    const roomSubheading = document.body.querySelector(
      '[data-slot="soundboard-room-subheading"]',
    );
    expect(roomSubheading?.textContent).toContain("Voice Lounge");

    // Built-in Default section keeps data-slot="soundboard-pack-heading" at bottom.
    const packHeading = document.body.querySelector(
      '[data-slot="soundboard-pack-heading"]',
    );
    expect(packHeading?.textContent).toBe("Tungstn");

    // Hover-only controls & zero nested <button> elements inside tiles.
    const tiles = Array.from(
      document.body.querySelectorAll<HTMLElement>('[data-slot="soundboard-tile"]'),
    );
    expect(tiles.length).toBeGreaterThan(0);
    const firstTile = tiles[0]!;
    const resting = firstTile.querySelector('[data-slot="soundboard-tile-resting-content"]');
    const playOverlay = firstTile.querySelector('[data-slot="soundboard-tile-play-overlay"]');
    const auditionBtn = firstTile.querySelector('[data-slot="soundboard-audition-button"]');
    const favBtn = firstTile.querySelector('[data-slot="soundboard-favorite-button"]');
    expect(resting?.className).toContain("group-hover/tile:opacity-20");
    expect(playOverlay?.className).toContain("opacity-0");
    expect(playOverlay?.className).toContain("group-hover/tile:opacity-100");
    expect(auditionBtn?.className).toContain("opacity-0");
    expect(auditionBtn?.className).toContain("pointer-events-none");
    expect(auditionBtn?.className).toContain("group-hover/tile:opacity-100");
    expect(favBtn?.className).toContain("opacity-0");
    expect(favBtn?.className).toContain("group-hover/tile:opacity-100");

    // Strict check: no <button> contains another <button>.
    for (const button of Array.from(firstTile.querySelectorAll("button"))) {
      expect(button.querySelector("button")).toBeNull();
    }
  });

  it("supports miniature siderail jump, expanding collapsed sections on rail click, and bidirectional scroll sync", async () => {
    seedSoundboardStates();
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });

    const railItems = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>(
        '[data-slot="soundboard-mini-rail-item"]',
      ),
    );
    expect(railItems.map((el) => el.getAttribute("data-section-kind"))).toEqual([
      "favorites",
      "space",
      "room",
      "personal",
      "built_in",
    ]);
    expect(railItems[0]?.getAttribute("data-active")).toBe("true");

    // Collapse the Personal section via its heading button.
    const personalHeading = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-section-heading"][data-section-id="personal"]',
    );
    expect(personalHeading?.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      personalHeading?.click();
    });
    expect(personalHeading?.getAttribute("aria-expanded")).toBe("false");
    expect(
      document.body.querySelector('button[aria-label="Play Applause"]'),
    ).toBeNull();

    // Clicking the Personal rail item expands it AND jumps VList to its row index.
    const personalRailBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-mini-rail-item"][data-section-id="personal"]',
    );
    await act(async () => {
      personalRailBtn?.click();
    });
    expect(personalHeading?.getAttribute("aria-expanded")).toBe("true");
    expect(personalRailBtn?.getAttribute("data-active")).toBe("true");
    expect(vlistHarness.scrollToIndex).toHaveBeenCalledWith(7, {
      align: "start",
    });

    // Advance past programmatic scroll lock and simulate scrolling to the standalone room row.
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 500);
    const standaloneRailBtn = document.body.querySelector<HTMLButtonElement>(
      `[data-slot="soundboard-mini-rail-item"][data-section-id="room:${STANDALONE_ROOM_ID}"]`,
    );
    const scrollIntoViewMock = vi.fn();
    if (standaloneRailBtn?.parentElement) {
      standaloneRailBtn.parentElement.scrollIntoView = scrollIntoViewMock;
    }

    // Row index 5 is the standalone room section-header (0:Fav hdr, 1:Fav grid, 2:Space hdr, 3:Room sub, 4:Room grid, 5:Standalone hdr).
    vlistHarness.findItemIndex.mockReturnValue(5);
    await act(async () => {
      vlistHarness.onScroll?.(180);
    });
    expect(standaloneRailBtn?.getAttribute("data-active")).toBe("true");
    expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: "nearest" });

    // Scrolling all the way to the bottom snaps active rail item to the bottom Default section.
    vlistHarness.scrollSize = 600;
    vlistHarness.viewportSize = 336;
    await act(async () => {
      vlistHarness.onScroll?.(264);
    });
    const builtinRailBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-mini-rail-item"][data-section-id="built_in:tungstn"]',
    );
    expect(builtinRailBtn?.getAttribute("data-active")).toBe("true");
    dateNowSpy.mockRestore();
  });

  it("filters sounds with fuzzy search across name, pack, room, and space and hides the miniature siderail", async () => {
    seedSoundboardStates();
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });

    expect(
      document.body.querySelector('[data-slot="soundboard-mini-rail"]'),
    ).not.toBeNull();

    const input = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="Search soundboard clips"]',
    );
    expect(input).not.toBeNull();

    await act(async () => {
      setInputValue(input, "appl");
    });

    expect(
      document.body.querySelector('[data-slot="soundboard-mini-rail"]'),
    ).toBeNull();
    const tiles = Array.from(
      document.body.querySelectorAll('[data-slot="soundboard-trigger-tile"]'),
    );
    expect(tiles).toHaveLength(1);
    expect(tiles[0]?.textContent).toContain("Applause");

    // Matches by space name too!
    await act(async () => {
      setInputValue(input, "Arcade Space");
    });
    const spaceTiles = Array.from(
      document.body.querySelectorAll('[data-slot="soundboard-trigger-tile"]'),
    );
    expect(spaceTiles.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Play Airhorn",
      "Play Rimshot",
    ]);
  });

  it("disables trigger tiles with MSC4576 tooltip when canPublishData is false while keeping audition enabled", async () => {
    seedSoundboardStates();
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          canPublishData={false}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });

    const triggerButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Play Rimshot"]',
    );
    expect(triggerButton).not.toBeNull();
    expect(triggerButton?.disabled).toBe(true);
    expect(triggerButton?.getAttribute("title")).toBeNull();
    expect(triggerButton?.getAttribute("data-tooltip")).toBe(
      "Your permissions in this call do not allow soundboard audio",
    );
    const disabledWrapper = triggerButton?.parentElement;
    expect(disabledWrapper?.getAttribute("role")).toBe("group");
    expect(disabledWrapper?.getAttribute("aria-label")).toBe("Play Rimshot");
    expect(disabledWrapper?.getAttribute("aria-disabled")).toBe("true");

    const auditionButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Preview Airhorn"]',
    );
    expect(auditionButton).not.toBeNull();
    expect(auditionButton?.disabled).toBe(false);

    await act(async () => {
      auditionButton?.click();
    });
    expect(soundboardAudioEngine.previewSound).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheKey: `${CLIENT_ID}::mxc://example.org/airhorn::sha-airhorn::${ROOM_ID}`,
        source: {
          accountId: CLIENT_ID,
          mxc: "mxc://example.org/airhorn",
          sha256: "sha-airhorn",
          roomId: ROOM_ID,
        },
        volume: 1.0,
      }),
    );

    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(soundboardAudioEngine.previewSound).mockRejectedValueOnce(
      new Error("Soundboard audio not found"),
    );
    await act(async () => {
      auditionButton?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toast.error).toHaveBeenCalledWith("Soundboard audio not found");
  });

  it("memoizes failed predecode warmup keys while open and does not poison next open on late failure", async () => {
    seedSoundboardStates();
    vi.mocked(soundboardAudioEngine.predecode).mockResolvedValue(false);

    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const initialCalls = vi.mocked(soundboardAudioEngine.predecode).mock.calls.length;
    expect(initialCalls).toBe(5);

    // Volume change re-runs predecode effect while open; failed keys are skipped.
    await act(async () => {
      useSoundboardAudioPreferenceStore.setState({ masterVolume: 75 });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(soundboardAudioEngine.predecode).toHaveBeenCalledTimes(initialCalls);

    // Late failure settling after close must not poison next open.
    vi.mocked(soundboardAudioEngine.predecode).mockClear();
    let resolveLate!: (ok: boolean) => void;
    vi.mocked(soundboardAudioEngine.predecode)
      .mockImplementationOnce(
        () => new Promise<boolean>((resolve) => { resolveLate = resolve; }),
      )
      .mockResolvedValue(true);

    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open={false}
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    expect(soundboardAudioEngine.predecode).toHaveBeenCalledTimes(5);

    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open={false}
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    await act(async () => {
      resolveLate(false);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
      await Promise.resolve();
    });
    expect(soundboardAudioEngine.predecode).toHaveBeenCalledTimes(10);
  });

  it("enforces allow_external_sounds=false and policy.enabled=false", async () => {
    seedSoundboardStates({ allow_external_sounds: false });
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });

    const roomButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Play Rimshot"]',
    );
    expect(roomButton?.disabled).toBe(false);

    const personalButton = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Play Applause"]',
    );
    expect(personalButton?.disabled).toBe(true);
    expect(personalButton?.getAttribute("title")).toBeNull();
    expect(personalButton?.getAttribute("data-tooltip")).toBe(
      "External sounds are disabled in this room",
    );

    // policy.enabled=false disables everything & skips predecode.
    vi.mocked(soundboardAudioEngine.predecode).mockClear();
    await act(async () => {
      seedSoundboardStates({ enabled: false });
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    const disabledBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Play Rimshot"]',
    );
    expect(disabledBtn?.disabled).toBe(true);
    expect(disabledBtn?.getAttribute("title")).toBeNull();
    expect(disabledBtn?.getAttribute("data-tooltip")).toBe(
      "Soundboard is disabled in this room",
    );
    expect(soundboardAudioEngine.predecode).not.toHaveBeenCalled();
  });

  it("shows strict-E2EE clips for active room with a lock indicator while hiding encrypted clips from other rooms", async () => {
    const catalog = makeDefaultCatalog();
    catalog.sections[0]!.rooms[0]!.sounds.push({
      room_id: ROOM_ID,
      pack_key: "default",
      pack_display_name: "Room Pack",
      scope: "room",
      is_external: false,
      item: {
        shortcode: "room_secret",
        body: "Room Secret",
        url: "mxc://example.org/room-secret",
        emoji: "🔒",
        emoji_url: null,
        volume: 1.0,
        sha256: "sha-room-secret",
        duration_ms: 1000,
        size: 4000,
        mimetype: "audio/ogg",
        has_encrypted_file: true,
      },
    });
    catalog.sections[1]!.sounds.push({
      room_id: STANDALONE_ROOM_ID,
      pack_key: "tavern",
      pack_display_name: "Tavern Pack",
      scope: "room",
      is_external: true,
      item: {
        shortcode: "other_secret",
        body: "Other Secret",
        url: "mxc://example.org/other-secret",
        emoji: "🤫",
        emoji_url: null,
        volume: 1.0,
        sha256: "sha-other-secret",
        duration_ms: 1000,
        size: 4000,
        mimetype: "audio/ogg",
        has_encrypted_file: true,
      },
    });

    seedSoundboardStates({}, catalog);
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });

    expect(
      document.body.querySelector('button[aria-label="Play Room Secret"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector(
        '[data-slot="soundboard-tile-encrypted-indicator"]',
      ),
    ).not.toBeNull();
    expect(
      document.body.querySelector('button[aria-label="Play Other Secret"]'),
    ).toBeNull();
  });

  it("renders legacy compat badge, shows #1..#8 favorite slot badges, updates Favorites reactively on star toggle, and preserves entrance preferences", async () => {
    seedSoundboardStates();
    const accountState =
      useSoundboardStore.getState().accountStateByClient[CLIENT_ID]!;
    const defaultEntrance = {
      room_id: "!vault:example.org",
      pack_key: "personal",
      shortcode: "applause",
    };
    const roomEntrances = {
      [ROOM_ID]: {
        room_id: ROOM_ID,
        pack_key: "default",
        shortcode: "airhorn",
      },
    };
    const setPreferences = vi.fn().mockImplementation(async (_c, prefs) => {
      const current = useSoundboardStore.getState().accountStateByClient[CLIENT_ID]!;
      useSoundboardStore.setState({
        accountStateByClient: {
          [CLIENT_ID]: { ...current, preferences: prefs },
        },
      });
      return prefs;
    });

    useSoundboardStore.setState({
      accountStateByClient: {
        [CLIENT_ID]: {
          ...accountState,
          preferences: {
            favorites: [
              // Slot #1 is missing/filtered -> Airhorn must show #2!
              { room_id: "!other-e2ee:example.org", pack_key: "other", shortcode: "other_enc" },
              { room_id: ROOM_ID, pack_key: "default", shortcode: "airhorn" },
            ],
            default_entrance: defaultEntrance,
            room_entrances: roomEntrances,
            version: 1,
          },
        },
      },
      setPreferences,
    });

    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          hasNonMsc4577Peers
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    expect(
      document.body.querySelector('[data-slot="soundboard-compat-fallback-badge"]'),
    ).toBeNull();

    await act(async () => {
      useSoundboardAudioPreferenceStore
        .getState()
        .setLegacyCompatFallbackEnabled(true);
    });
    expect(
      document.body.querySelector('[data-slot="soundboard-compat-fallback-badge"]'),
    ).not.toBeNull();

    // Favorites section shows Airhorn with true slot badge #2.
    const slotBadge = document.body.querySelector<HTMLElement>(
      '[data-slot="soundboard-favorite-slot-badge"]',
    );
    expect(slotBadge).not.toBeNull();
    expect(slotBadge?.textContent?.trim()).toBe("#2");
    expect(slotBadge?.getAttribute("data-slot-number")).toBe("2");

    // Unfavoriting preserves entrance prefs AND immediately removes the Favorites section.
    const unfavBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Airhorn from favorites"]',
    );
    expect(unfavBtn).not.toBeNull();
    await act(async () => {
      unfavBtn?.click();
      await Promise.resolve();
    });
    expect(setPreferences).toHaveBeenCalledWith(
      CLIENT_ID,
      expect.objectContaining({
        default_entrance: defaultEntrance,
        room_entrances: roomEntrances,
      }),
    );
    expect(
      document.body.querySelector(
        '[data-slot="soundboard-section-heading"][data-section-kind="favorites"]',
      ),
    ).toBeNull();
  });

  it("disables favorite toggling when accountState is missing", async () => {
    seedSoundboardStates();
    const setPreferences = vi.fn();
    useSoundboardStore.setState({
      accountStateByClient: {},
      loadingAccountByClient: { [CLIENT_ID]: false },
      loadAccountSoundboardState: vi
        .fn()
        .mockRejectedValue(new Error("account load failed")),
      setPreferences,
    });

    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
      await Promise.resolve();
    });

    const favBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Favorite Airhorn"]',
    );
    expect(favBtn).not.toBeNull();
    expect(favBtn?.disabled).toBe(true);
    await act(async () => {
      favBtn?.click();
    });
    expect(setPreferences).not.toHaveBeenCalled();
  });

  it("stops playback on Stop All, toggles master mute, cancels audition on trigger/close, and triggers built-in clips", async () => {
    seedSoundboardStates();
    const stopAllLocal = vi.fn();
    const stopAllOwn = vi.fn().mockResolvedValue({ ok: true });
    const triggerSound = vi.fn().mockResolvedValue({ play_id: "play-1" });
    useSoundboardStore.setState({ stopAllLocal, stopAllOwn, triggerSound });

    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });

    vi.mocked(soundboardAudioEngine.stopPreview).mockClear();
    const quackBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Play Quack"]',
    );
    expect(quackBtn?.textContent).toContain("🦆");
    await act(async () => {
      quackBtn?.click();
    });
    expect(soundboardAudioEngine.stopPreview).toHaveBeenCalledTimes(1);
    expect(triggerSound).toHaveBeenCalledWith(
      expect.objectContaining({
        mxc: "mxc://builtin.tungstn.invalid/quack",
        shortcode: "quack",
        body: "Quack",
        emoji: "🦆",
      }),
    );

    const stopAllBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Stop All"),
    );
    await act(async () => {
      stopAllBtn?.click();
    });
    expect(stopAllLocal).toHaveBeenCalledTimes(1);
    expect(stopAllOwn).toHaveBeenCalledWith(CLIENT_ID, ROOM_ID);

    const muteBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Mute soundboard"]',
    );
    await act(async () => {
      muteBtn?.click();
    });
    expect(useSoundboardAudioPreferenceStore.getState().isMuted).toBe(true);

    vi.mocked(soundboardAudioEngine.stopPreview).mockClear();
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open={false}
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    expect(soundboardAudioEngine.stopPreview).toHaveBeenCalledTimes(1);
  });

  it("shows error state with Retry without looping when loading fails, and refreshes picker catalog after upload", async () => {
    const loadRoomSoundboardState = vi
      .fn()
      .mockRejectedValue(new Error("Homeserver unreachable"));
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
    const loadPickerCatalog = vi
      .fn()
      .mockRejectedValue(new Error("Homeserver unreachable"));

    useSoundboardStore.setState({
      loadRoomSoundboardState,
      loadAccountSoundboardState,
      loadPickerCatalog,
    });

    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(loadPickerCatalog).toHaveBeenCalledTimes(1);
    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Homeserver unreachable");

    const retryBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
    });
    expect(loadPickerCatalog).toHaveBeenCalledTimes(2);

    // Upload flow adds sound and forces picker catalog refresh.
    let seededLoadCatalog!: ReturnType<typeof vi.fn>;
    const addRoomSound = vi.fn();
    await act(async () => {
      const seeded = seedSoundboardStates();
      seededLoadCatalog = seeded.loadPickerCatalog;
      addRoomSound.mockResolvedValue(
        useSoundboardStore.getState().roomStateByKey[
          soundboardRoomStateKey(CLIENT_ID, ROOM_ID)
        ]!.packs[0],
      );
      useSoundboardStore.setState({ addRoomSound });
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    seededLoadCatalog.mockClear();

    const addSoundBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Add Sound"),
    );
    expect(addSoundBtn).toBeDefined();
    await act(async () => {
      addSoundBtn?.click();
    });

    const submitUploadBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="mock-upload-submit"]',
    );
    expect(submitUploadBtn).not.toBeNull();
    await act(async () => {
      submitUploadBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(addRoomSound).toHaveBeenCalledWith(
      CLIENT_ID,
      ROOM_ID,
      "default",
      "new_horn",
      "New Horn",
      [1, 2, 3, 4],
      "📣",
      null,
      1.0,
      900,
      false,
    );
    expect(seededLoadCatalog).toHaveBeenCalledWith(CLIENT_ID, ROOM_ID, {
      force: true,
    });
  });

  it("resets miniature siderail active section after clearing search and after closing/reopening popover", async () => {
    seedSoundboardStates();
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });

    const getActiveRailId = () =>
      document.body
        .querySelector('[data-slot="soundboard-mini-rail-item"][data-active="true"]')
        ?.getAttribute("data-section-id") ?? null;

    expect(getActiveRailId()).toBe("favorites");

    // Jump to Personal section in miniature rail.
    const personalRailBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-mini-rail-item"][data-section-id="personal"]',
    );
    await act(async () => {
      personalRailBtn?.click();
    });
    expect(getActiveRailId()).toBe("personal");

    // Type search then clear search -> siderail resets to top section and scrolls list to 0.
    const input = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="Search soundboard clips"]',
    );
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      setter?.call(input, "quack");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.querySelector('[data-slot="soundboard-mini-rail"]')).toBeNull();

    await act(async () => {
      setter?.call(input, "");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(getActiveRailId()).toBe("favorites");

    // Jump to Built-in, then close and reopen popover -> active rail resets to top section.
    const builtinRailBtn = document.body.querySelector<HTMLButtonElement>(
      '[data-slot="soundboard-mini-rail-item"][data-section-id="built_in:tungstn"]',
    );
    await act(async () => {
      builtinRailBtn?.click();
    });
    expect(getActiveRailId()).toBe("built_in:tungstn");

    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open={false}
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    await act(async () => {
      root.render(
        <SoundboardPopover
          clientId={CLIENT_ID}
          roomId={ROOM_ID}
          open
          trigger={<Button type="button">Open</Button>}
        />,
      );
    });
    expect(getActiveRailId()).toBe("favorites");
  });
});
