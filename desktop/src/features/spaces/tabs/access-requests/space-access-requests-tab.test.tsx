// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomKnockRequests, SpaceSummary } from "@/core/types";
import type { SpaceSettingsContext } from "../../context/space-settings-context";
import { SpaceAccessRequestsTab } from "./space-access-requests-tab";

const roomBridgeMocks = vi.hoisted(() => ({
  acceptKnockRequest: vi.fn(),
  declineKnockRequest: vi.fn(),
  banKnockRequest: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    acceptKnockRequest: (...args: unknown[]) => roomBridgeMocks.acceptKnockRequest(...args),
    declineKnockRequest: (...args: unknown[]) => roomBridgeMocks.declineKnockRequest(...args),
    banKnockRequest: (...args: unknown[]) => roomBridgeMocks.banKnockRequest(...args),
  };
});

describe("SpaceAccessRequestsTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    roomBridgeMocks.acceptKnockRequest.mockResolvedValue(undefined);
    roomBridgeMocks.declineKnockRequest.mockResolvedValue(undefined);
    roomBridgeMocks.banKnockRequest.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders read-only notice and disables all buttons when user has no knock action permissions", async () => {
    await renderTab(
      makeContext({
        knockRequests: {
          can_accept: false,
          can_decline: false,
          can_ban: false,
          requests: [
            {
              avatar_url: null,
              display_name: "Alice",
              event_id: "$evt-1",
              is_seen: false,
              reason: "Let me in",
              timestamp: 1,
              user_id: "@alice:example.org",
            },
          ],
        },
      }),
    );

    expect(container.textContent).toContain(
      "You can view pending access requests, but you need permission to invite, kick, or ban members to act on them.",
    );

    const acceptBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Accept request"]');
    const declineBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Decline request"]');
    const banBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Ban requester"]');
    expect(acceptBtn?.disabled).toBe(true);
    expect(declineBtn?.disabled).toBe(true);
    expect(banBtn?.disabled).toBe(true);
    expect(banBtn?.className).toContain("text-destructive");
    expect(banBtn?.className).toContain("hover:bg-destructive/10");
  });

  it("avoids duplicating Matrix ID when display_name is null or identical to user_id, and uses an elevated bg-card list", async () => {
    await renderTab(
      makeContext({
        knockRequests: {
          can_accept: true,
          can_decline: true,
          can_ban: true,
          requests: [
            {
              avatar_url: null,
              display_name: null,
              event_id: "$evt-1",
              is_seen: false,
              reason: null,
              timestamp: 1,
              user_id: "@bob:example.org",
            },
            {
              avatar_url: null,
              display_name: "@carol:example.org",
              event_id: "$evt-2",
              is_seen: false,
              reason: "  ",
              timestamp: 2,
              user_id: "@carol:example.org",
            },
            {
              avatar_url: null,
              display_name: "Dana",
              event_id: "$evt-3",
              is_seen: false,
              reason: "Working on frontend",
              timestamp: 3,
              user_id: "@dana:example.org",
            },
          ],
        },
      }),
    );

    const list = container.querySelector("ul");
    expect(list?.className).toContain("bg-card");
    expect(list?.className).toContain("rounded-xl");

    const rows = Array.from(container.querySelectorAll("li"));
    expect(rows).toHaveLength(3);

    // @bob:example.org rendered only once (not duplicated as subtitle).
    expect((rows[0]!.textContent ?? "").split("@bob:example.org").length - 1).toBe(1);
    // @carol:example.org rendered only once (display_name === user_id).
    expect((rows[1]!.textContent ?? "").split("@carol:example.org").length - 1).toBe(1);
    // Dana renders both display name, Matrix ID, and reason.
    expect(rows[2]!.textContent).toContain("Dana");
    expect(rows[2]!.textContent).toContain("@dana:example.org");
    expect(rows[2]!.textContent).toContain("Working on frontend");
  });

  it("disables all row action buttons and shows spinner while an action is in flight", async () => {
    let resolveAccept!: () => void;
    roomBridgeMocks.acceptKnockRequest.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveAccept = resolve;
      }),
    );
    const reloadKnockRequests = vi.fn().mockResolvedValue(undefined);
    const reloadSpaces = vi.fn().mockResolvedValue(undefined);
    const reloadSettings = vi.fn().mockResolvedValue(undefined);

    await renderTab(
      makeContext({
        reloadKnockRequests,
        reloadSpaces,
        reloadSettings,
        knockRequests: makeTwoRequests(),
      }),
    );

    const acceptButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="Accept request"]'),
    );
    const declineButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="Decline request"]'),
    );
    const banButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="Ban requester"]'),
    );

    await act(async () => {
      acceptButtons[0]!.click();
    });

    // While in flight, all action buttons across rows are disabled and the active button renders a spinner.
    for (const button of [...acceptButtons, ...declineButtons, ...banButtons]) {
      expect(button.disabled).toBe(true);
    }
    expect(acceptButtons[0]!.querySelector(".animate-spin")).not.toBeNull();
    expect(declineButtons[0]!.querySelector(".animate-spin")).toBeNull();

    await act(async () => {
      resolveAccept();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(reloadSpaces).toHaveBeenCalledTimes(1);
    expect(reloadSettings).toHaveBeenCalledTimes(1);
    expect(reloadKnockRequests).toHaveBeenCalledTimes(1);
    expect(acceptButtons[0]!.querySelector(".animate-spin")).toBeNull();
    expect(acceptButtons[0]!.disabled).toBe(false);
  });

  it("renders a borderless error alert banner when a knock action rejects", async () => {
    roomBridgeMocks.declineKnockRequest.mockRejectedValue(new Error("Permission denied"));

    await renderTab(makeContext({ knockRequests: makeTwoRequests() }));

    const declineBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Decline request"]',
    )!;
    await act(async () => {
      declineBtn.click();
    });

    await vi.waitFor(() => {
      const alert = container.querySelector<HTMLElement>('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Permission denied");
      expect(alert?.className).toContain("bg-destructive/10");
      expect(alert?.className).toContain("text-destructive");
    });
  });

  it("falls back to Matrix ID once without blank text when display_name is empty or whitespace", async () => {
    await renderTab(
      makeContext({
        knockRequests: {
          can_accept: true,
          can_decline: true,
          can_ban: true,
          requests: [
            {
              avatar_url: null,
              display_name: "",
              event_id: "$evt-empty",
              is_seen: false,
              reason: null,
              timestamp: 1,
              user_id: "@empty:example.org",
            },
            {
              avatar_url: null,
              display_name: "   ",
              event_id: "$evt-ws",
              is_seen: false,
              reason: null,
              timestamp: 2,
              user_id: "@spaces:example.org",
            },
          ],
        },
      }),
    );

    const rows = Array.from(container.querySelectorAll("li"));
    expect(rows).toHaveLength(2);
    expect((rows[0]!.textContent ?? "").split("@empty:example.org").length - 1).toBe(1);
    expect((rows[1]!.textContent ?? "").split("@spaces:example.org").length - 1).toBe(1);
    expect(rows[0]!.querySelector('[data-slot="avatar-fallback"]')?.textContent?.trim()).not.toBe("");
    expect(rows[1]!.querySelector('[data-slot="avatar-fallback"]')?.textContent?.trim()).not.toBe("");
  });

  it("prioritizes load error with Retry over stale actionError and clears stale actionError when Retry is clicked", async () => {
    roomBridgeMocks.declineKnockRequest.mockRejectedValue(new Error("Stale action error"));
    const reloadKnockRequests = vi.fn().mockResolvedValue(undefined);

    await renderTab(
      makeContext({
        knockRequests: makeTwoRequests(),
        reloadKnockRequests,
      }),
    );

    const declineBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Decline request"]',
    )!;
    await act(async () => {
      declineBtn.click();
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Stale action error");
    });

    // Subsequent load failure replaces knockRequests with null and sets knockRequestsError.
    await renderTab(
      makeContext({
        knockRequests: null,
        knockRequestsError: "Server down",
        reloadKnockRequests,
      }),
    );

    const alert = container.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toContain("Server down");
    expect(alert?.textContent).not.toContain("Stale action error");

    const retryBtn = Array.from(alert?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
      (btn) => btn.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn!.click();
    });
    expect(reloadKnockRequests).toHaveBeenCalledTimes(1);

    // Once reload succeeds, stale actionError does not resurface.
    await renderTab(
      makeContext({
        knockRequests: makeTwoRequests(),
        knockRequestsError: null,
        reloadKnockRequests,
      }),
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("still reloads knock requests and surfaces an error if post-accept refresh rejects", async () => {
    const reloadKnockRequests = vi.fn().mockResolvedValue(undefined);
    const reloadSpaces = vi.fn().mockRejectedValue(new Error("Space list refresh failed"));
    const reloadSettings = vi.fn().mockResolvedValue(undefined);

    await renderTab(
      makeContext({
        knockRequests: makeTwoRequests(),
        reloadKnockRequests,
        reloadSpaces,
        reloadSettings,
      }),
    );

    const acceptBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Accept request"]',
    )!;
    await act(async () => {
      acceptBtn.click();
    });

    await vi.waitFor(() => {
      expect(reloadKnockRequests).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "Space list refresh failed",
      );
    });
  });

  async function renderTab(context: SpaceSettingsContext) {
    await act(async () => {
      root.render(<SpaceAccessRequestsTab {...context} />);
    });
  }
});

function makeTwoRequests(): RoomKnockRequests {
  return {
    can_accept: true,
    can_decline: true,
    can_ban: true,
    requests: [
      {
        avatar_url: null,
        display_name: "Alice",
        event_id: "$evt-1",
        is_seen: false,
        reason: "Hello",
        timestamp: 1,
        user_id: "@alice:example.org",
      },
      {
        avatar_url: null,
        display_name: "Bob",
        event_id: "$evt-2",
        is_seen: false,
        reason: null,
        timestamp: 2,
        user_id: "@bob:example.org",
      },
    ],
  };
}

function makeContext(overrides: Partial<SpaceSettingsContext> = {}): SpaceSettingsContext {
  const space: SpaceSummary = {
    client_id: "client-1",
    space_id: "!space:example.org",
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
    ...overrides,
  };
}
