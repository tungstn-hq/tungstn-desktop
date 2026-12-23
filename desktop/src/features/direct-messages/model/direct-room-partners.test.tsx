// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRoomMembers } from "@/core/bridge/rooms";
import { MemberPresence, MemberRole, type MemberInfo } from "@/core/types";
import {
  clearDirectRoomPartnerCache,
  directRoomPartnerKey,
  useDirectRoomPartners,
} from "./direct-room-partners";

vi.mock("@/core/bridge/rooms", () => ({ getRoomMembers: vi.fn() }));
vi.mock("@/shared/avatar-cache", () => ({ preloadAvatar: vi.fn() }));

const room = { client_id: "c1", room_id: "!dm:example.org" };
const rooms = [room];

function PartnerProbe({ testId }: { testId: string }) {
  const partners = useDirectRoomPartners(rooms, "@me:example.org");
  const partner = partners[directRoomPartnerKey(room)];
  return <div data-testid={testId}>{partner?.avatar_url ?? "none"}</div>;
}

describe("useDirectRoomPartners", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearDirectRoomPartnerCache();
    vi.mocked(getRoomMembers).mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    clearDirectRoomPartnerCache();
  });

  it("synchronizes partner resolution across concurrent consumers without duplicate fetches", async () => {
    let resolveMembers!: (members: MemberInfo[]) => void;
    vi.mocked(getRoomMembers).mockImplementation(
      () => new Promise<MemberInfo[]>((resolve) => { resolveMembers = resolve; }),
    );

    await act(async () => {
      root.render(
        <>
          <PartnerProbe testId="sidebar" />
          <PartnerProbe testId="inbox" />
        </>,
      );
    });

    expect(getRoomMembers).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="sidebar"]')?.textContent).toBe("none");
    expect(container.querySelector('[data-testid="inbox"]')?.textContent).toBe("none");

    await act(async () => {
      resolveMembers([
        {
          user_id: "@me:example.org",
          display_name: "Me",
          avatar_url: null,
          role: MemberRole.Member,
          presence: MemberPresence.Online,
          power_level: 0,
          is_creator: false,
        },
        {
          user_id: "@henk:example.org",
          display_name: "Henk",
          avatar_url: "mxc://example.org/henk",
          role: MemberRole.Member,
          presence: MemberPresence.Online,
          power_level: 0,
          is_creator: false,
        },
      ]);
    });

    expect(container.querySelector('[data-testid="sidebar"]')?.textContent).toBe("mxc://example.org/henk");
    expect(container.querySelector('[data-testid="inbox"]')?.textContent).toBe("mxc://example.org/henk");
  });
});
