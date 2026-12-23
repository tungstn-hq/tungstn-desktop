// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AvatarMotionPolicyProvider } from "@/components/avatar-motion";
import { commitPreference } from "@/core/preferences/preference-commits";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import { MemberPresence, MemberRole, type MemberInfo } from "@/core/types";
import { profileCache } from "@/features/profile";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import * as mediaUrls from "@/shared/media-thumbnail-cache-url";
import { useClientStore } from "@/stores/client-store";
import { MemberList } from "./member-list";

const prefMocks = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  pendingResolvers: new Map<string, Array<(value: unknown) => void>>(),
  holdShowMemberCardBackgrounds: false,
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: vi.fn((key: string) => {
    if (prefMocks.holdShowMemberCardBackgrounds && key.endsWith(preferenceKeys.showMemberCardBackgrounds)) {
      return new Promise((resolve) => {
        const list = prefMocks.pendingResolvers.get(key) ?? [];
        list.push(resolve);
        prefMocks.pendingResolvers.set(key, list);
      });
    }
    if (prefMocks.values.has(key)) return Promise.resolve(prefMocks.values.get(key));
    const bareKey = key.replace(/^accounts\.[^.]+\./, "");
    if (prefMocks.values.has(bareKey)) return Promise.resolve(prefMocks.values.get(bareKey));
    return Promise.resolve(null);
  }),
  setPreference: vi.fn(async (key: string, value: unknown) => {
    prefMocks.values.set(key, value);
  }),
}));

vi.mock("@/core/bridge/events", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/bridge/events")>(),
  onCoreEvent: () => () => {},
}));

vi.mock("@/core/bridge/profile", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/bridge/profile")>(),
  getMyProfile: vi.fn().mockResolvedValue({
    user_id: "@me:example.org",
    device_id: "DEV1",
    display_name: "Me",
    avatar_url: null,
    banner_url: null,
    profile_status: null,
    profile_bio: null,
    username_style: null,
    username_style_state: "absent",
    member_card_background: null,
    member_card_background_state: "absent",
  }),
  getUserProfile: vi.fn().mockResolvedValue({
    user_id: "@alice:example.org",
    display_name: "Alice",
    avatar_url: null,
    banner_url: null,
    profile_status: null,
    profile_bio: null,
    username_style: null,
    username_style_state: "absent",
    member_card_background: {
      version: 1,
      url: "mxc://example.org/card-bg",
      animated: true,
    },
    member_card_background_state: "valid",
  }),
}));

const roomMocks = vi.hoisted(() => ({
  getRoomMembers: vi.fn(),
}));

const aliceMember: MemberInfo = {
  user_id: "@alice:example.org",
  display_name: "Alice",
  avatar_url: null,
  role: MemberRole.Member,
  presence: MemberPresence.Online,
  is_creator: false,
  power_level: 0,
};

vi.mock("@/core/bridge/rooms", () => ({
  getRoomMembers: roomMocks.getRoomMembers,
  getRoomPowerLevels: vi.fn().mockResolvedValue(null),
  getRoomPowerLevelTags: vi.fn().mockResolvedValue({
    tags: [],
    source: "None",
    can_edit: false,
  }),
  getRoomPermissions: vi.fn().mockResolvedValue({
    can_ban: false,
    can_kick: false,
    can_invite: false,
    can_redact_others: false,
    can_change_roles: false,
    can_change_room_info: false,
    can_change_visibility: false,
    can_change_emoticons: false,
    can_send_messages: true,
    can_send_reactions: true,
  }),
}));

vi.mock("virtua", () => ({
  VList: ({
    children,
    data,
  }: {
    children: (item: unknown, index: number) => React.ReactElement;
    data?: ArrayLike<unknown>;
  }) =>
    createElement(
      "div",
      { "data-testid": "vlist" },
      Array.from(data ?? []).map((item, index) =>
        createElement("div", { key: (item as { key?: string })?.key ?? index }, children(item, index)),
      ),
    ),
}));

class MockIntersectionObserver implements IntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds = [0];
  readonly observed = new Set<Element>();

  constructor(private readonly callback: IntersectionObserverCallback) {
    MockIntersectionObserver.instances.push(this);
  }

  observe = (target: Element) => {
    this.observed.add(target);
  };

  unobserve = (target: Element) => {
    this.observed.delete(target);
  };

  disconnect = () => {
    this.observed.clear();
  };

  takeRecords = () => [];

  triggerAll(isIntersecting: boolean) {
    const entries = [...this.observed].map((target) => ({
      target,
      isIntersecting,
      intersectionRatio: isIntersecting ? 1 : 0,
    })) as IntersectionObserverEntry[];
    if (entries.length > 0) this.callback(entries, this);
  }
}

function triggerAllIntersections(isIntersecting: boolean) {
  for (const instance of [...MockIntersectionObserver.instances]) {
    instance.triggerAll(isIntersecting);
  }
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("MemberList card background zero-download gate", () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalIO: typeof globalThis.IntersectionObserver;

  beforeEach(() => {
    profileCache.reset();
    prefMocks.values.clear();
    prefMocks.pendingResolvers.clear();
    prefMocks.holdShowMemberCardBackgrounds = false;
    roomMocks.getRoomMembers.mockResolvedValue([aliceMember]);
    MockIntersectionObserver.instances = [];

    originalIO = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;

    useClientStore.setState({ activeClientId: "client-1" });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    // Seed Alice's profile in cache so tests distinguish observation vs rendering clearly.
    profileCache.seed("client-1", {
      user_id: "@alice:example.org",
      display_name: "Alice",
      avatar_url: null,
      banner_url: null,
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent",
      member_card_background: {
        version: 1,
        url: "mxc://example.org/card-bg",
        animated: true,
      },
      member_card_background_state: "valid",
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    globalThis.IntersectionObserver = originalIO;
    vi.restoreAllMocks();
  });

  function renderMemberList(options?: { density?: "default" | "compact"; autoplayGifs?: boolean; windowActive?: boolean }) {
    return createElement(
      AvatarMotionPolicyProvider,
      { autoplayGifs: options?.autoplayGifs ?? false, windowActive: options?.windowActive ?? true },
      createElement(
        UserInfoPopoverProvider,
        null,
        createElement(MemberList, {
          clientId: "client-1",
          roomId: "!room:example.org",
          density: options?.density ?? "default",
        }),
      ),
    );
  }

  it("fails closed while preference is loading and performs zero network/observe/img mounts when disabled", async () => {
    prefMocks.values.set(preferenceKeys.showUsernameStyles, false);
    prefMocks.holdShowMemberCardBackgrounds = true;

    const observeSpy = vi.spyOn(profileCache, "observe");
    const thumbSpy = vi.spyOn(mediaUrls, "buildMediaThumbnailCacheUrl");
    const playbackSpy = vi.spyOn(mediaUrls, "scopedMediaUrl");

    await act(async () => {
      root.render(renderMemberList());
      await flush();
    });
    await act(async () => {
      triggerAllIntersections(true);
      await flush();
    });

    // While preference is still loading: zero background images, zero URL builds, zero observe calls.
    expect(container.querySelector('[data-slot="member-card-background"]')).toBeNull();
    expect(container.querySelector('[data-slot="member-card-background-static"]')).toBeNull();
    expect(observeSpy).not.toHaveBeenCalled();
    expect(thumbSpy).not.toHaveBeenCalled();
    expect(playbackSpy).not.toHaveBeenCalled();

    // Now resolve preference as `false`.
    await act(async () => {
      for (const resolvers of prefMocks.pendingResolvers.values()) {
        for (const resolve of resolvers) resolve(false);
      }
      await flush();
    });
    await act(async () => {
      triggerAllIntersections(true);
      await flush();
    });

    expect(container.querySelector('[data-slot="member-card-background"]')).toBeNull();
    expect(observeSpy).not.toHaveBeenCalled();
    expect(thumbSpy).not.toHaveBeenCalled();
    expect(playbackSpy).not.toHaveBeenCalled();
  });

  it("works independently when showUsernameStyles is false, gates animation, and immediately unmounts on live toggle-off", async () => {
    prefMocks.values.set(preferenceKeys.showUsernameStyles, false);
    prefMocks.values.set(preferenceKeys.showMemberCardBackgrounds, true);

    const observeSpy = vi.spyOn(profileCache, "observe");

    await act(async () => {
      root.render(renderMemberList({ autoplayGifs: false }));
      await flush();
    });
    await act(async () => {
      triggerAllIntersections(true);
      await flush();
    });

    const staticImg = container.querySelector(
      '[data-slot="member-card-background-static"]',
    ) as HTMLImageElement | null;
    expect(staticImg).not.toBeNull();
    expect(staticImg?.src).toContain("tungstn-media-cache://thumbnail");
    expect(staticImg?.src).toContain("method=scale");
    expect(staticImg?.src).toContain("animated=false");
    const backgroundSlot = container.querySelector(
      '[data-slot="member-card-background"]',
    ) as HTMLElement | null;
    expect(backgroundSlot?.style.maskImage).toContain("linear-gradient");
    expect(container.querySelector('[data-slot="member-card-background-scrim"]')).toBeNull();
    // Autoplay is off and row is not hovered -> zero animated playback fetch!
    expect(container.querySelector('[data-slot="member-card-background-animated"]')).toBeNull();
    expect(observeSpy).toHaveBeenCalledWith("client-1", "@alice:example.org");

    // Live toggle off -> immediately unmounts background elements.
    await act(async () => {
      await commitPreference({
        key: preferenceKeys.showMemberCardBackgrounds,
        storageKey: `accounts.client-1.${preferenceKeys.showMemberCardBackgrounds}`,
        value: false,
      });
      await flush();
    });

    expect(container.querySelector('[data-slot="member-card-background"]')).toBeNull();
    expect(container.querySelector('[data-slot="member-card-background-static"]')).toBeNull();
  });

  it("never renders card backgrounds in compact density", async () => {
    prefMocks.values.set(preferenceKeys.showUsernameStyles, false);
    prefMocks.values.set(preferenceKeys.showMemberCardBackgrounds, true);

    const observeSpy = vi.spyOn(profileCache, "observe");

    await act(async () => {
      root.render(renderMemberList({ density: "compact" }));
      await flush();
    });
    await act(async () => {
      triggerAllIntersections(true);
      await flush();
    });

    expect(container.querySelector('[data-slot="member-card-background"]')).toBeNull();
    expect(observeSpy).not.toHaveBeenCalled();
  });
});
