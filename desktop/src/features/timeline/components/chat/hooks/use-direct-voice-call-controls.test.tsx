// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Permissions, RoomSummary } from "@/core/types";
import { resetRoomPermissionsCache } from "@/features/permissions";
import { useVoiceStore, type VoiceSession } from "@/features/voice";
import { launchRoom } from "@/test/launch-fixtures";
import { useDirectVoiceCallControls } from "./use-direct-voice-call-controls";

const mocks = vi.hoisted(() => ({
  getRoomPermissions: vi.fn(),
  leaveVoiceCall: vi.fn(),
  joinRoom: vi.fn(async () => undefined),
}));

vi.mock("@/core/bridge/rooms", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/rooms")>(
    "@/core/bridge/rooms",
  );
  return {
    ...actual,
    getRoomPermissions: (clientId: string, roomId: string) =>
      mocks.getRoomPermissions(clientId, roomId),
  };
});

vi.mock("@/core/commands/use-command", () => ({
  useCommandHandler: () => mocks.leaveVoiceCall,
}));

function makePermissions(overrides: Partial<Permissions> = {}): Permissions {
  return {
    can_send_message: true,
    can_edit_name: false,
    can_edit_avatar: false,
    can_edit_topic: false,
    can_kick: false,
    can_ban: false,
    can_invite: true,
    can_change_roles: false,
    can_enable_e2ee: false,
    can_change_visibility: false,
    can_redact_others: false,
    can_edit_emoticons: false,
    can_edit_children: false,
    can_upgrade_room: false,
    can_join_voice: true,
    ...overrides,
  };
}

function makeActiveSession(roomId: string): VoiceSession {
  return {
    sessionId: "session-dm",
    roomId,
    clientId: "client-1",
    liveKitServerUrl: "wss://livekit.example.org",
    isMuted: false,
    isDeafened: false,
    isPushToTalkEnabled: false,
    isPushToTalkActive: false,
    isTransmitting: false,
    e2eeRequired: false,
    e2eeEnabled: false,
    e2eeSetup: false,
    e2eeKeyId: null,
    e2eeAuthority: null,
    e2eeVerificationRequired: false,
    e2eeError: null,
    participants: [],
    participantUserIds: {},
    activeSpeakers: [],
    participantMuteStates: {},
    isCameraSharing: false,
    isCameraSharingPending: false,
    isScreenSharing: false,
    isScreenSharingPending: false,
    mediaError: null,
    videoPublications: [],
    videoTracks: [],
    audioTracks: [],
  };
}

describe("useDirectVoiceCallControls", () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: ReturnType<typeof useDirectVoiceCallControls>;

  function Harness({
    clientId,
    room,
    roomId,
  }: {
    clientId: string;
    room: RoomSummary | undefined;
    roomId: string;
  }) {
    latest = useDirectVoiceCallControls({ clientId, room, roomId });
    return null;
  }

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    latest = undefined;
    mocks.getRoomPermissions.mockReset().mockResolvedValue(makePermissions());
    mocks.leaveVoiceCall.mockReset();
    mocks.joinRoom.mockReset().mockResolvedValue(undefined);
    resetRoomPermissionsCache();
    useVoiceStore.setState({
      joinState: { status: "uninitialized" },
      joinRoom: mocks.joinRoom,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetRoomPermissionsCache();
    useVoiceStore.setState({ joinState: { status: "uninitialized" } });
  });

  it("returns undefined for non-direct or group rooms without fetching permissions", async () => {
    const groupDm = launchRoom({
      client_id: "client-1",
      room_id: "!group-dm:example.org",
      is_direct: true,
      member_count: 3,
    });

    await act(async () => {
      root.render(<Harness clientId="client-1" room={groupDm} roomId={groupDm.room_id} />);
    });

    expect(latest).toBeUndefined();
    expect(mocks.getRoomPermissions).not.toHaveBeenCalled();
  });

  it("disables starting a 1:1 DM call when can_join_voice is false without flashing denied while loading", async () => {
    let resolvePermissions!: (value: Permissions) => void;
    mocks.getRoomPermissions.mockImplementationOnce(
      () => new Promise<Permissions>((resolve) => { resolvePermissions = resolve; }),
    );
    const dm = launchRoom({
      client_id: "client-1",
      room_id: "!dm:example.org",
      is_direct: true,
      member_count: 2,
    });

    await act(async () => {
      root.render(<Harness clientId="client-1" room={dm} roomId={dm.room_id} />);
    });

    expect(latest?.disabled).toBe(false);
    expect(latest?.permissionDenied).toBe(false);

    await act(async () => {
      resolvePermissions(makePermissions({ can_join_voice: false }));
    });

    await vi.waitFor(() => {
      expect(latest?.disabled).toBe(true);
      expect(latest?.permissionDenied).toBe(true);
    });

    latest?.onClick();
    expect(mocks.joinRoom).not.toHaveBeenCalled();
  });

  it("starts a 1:1 DM call when can_join_voice is true and keeps leave enabled even if permission is revoked", async () => {
    const dm = launchRoom({
      client_id: "client-1",
      room_id: "!dm:example.org",
      is_direct: true,
      member_count: 2,
    });

    await act(async () => {
      root.render(<Harness clientId="client-1" room={dm} roomId={dm.room_id} />);
    });

    await vi.waitFor(() => {
      expect(mocks.getRoomPermissions).toHaveBeenCalledWith("client-1", "!dm:example.org");
    });
    expect(latest?.disabled).toBe(false);
    expect(latest?.permissionDenied).toBe(false);

    latest?.onClick();
    expect(mocks.joinRoom).toHaveBeenCalledWith("client-1", "!dm:example.org");

    resetRoomPermissionsCache();
    mocks.getRoomPermissions.mockResolvedValueOnce(makePermissions({ can_join_voice: false }));
    await act(async () => {
      useVoiceStore.setState({
        joinState: { status: "success", data: makeActiveSession(dm.room_id) },
      });
    });

    await vi.waitFor(() => {
      expect(latest?.active).toBe(true);
      expect(latest?.disabled).toBe(false);
      expect(latest?.permissionDenied).toBe(false);
    });

    latest?.onClick();
    expect(mocks.leaveVoiceCall).toHaveBeenCalledOnce();
  });
});
