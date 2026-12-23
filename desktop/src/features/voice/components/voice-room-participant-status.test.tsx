// @vitest-environment happy-dom

import { Track } from "livekit-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemberPresence, MemberRole } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { useVoiceStore } from "../state/voice-store";
import { useRemoteParticipantAudioPreferenceStore } from "../state/remote-participant-audio-preferences";
import {
  baseRoom,
  bridgeMocks,
  makeSession,
  makeVideoTrack,
  renderVoiceRoomView,
  setupVoiceRoomViewTest,
  teardownVoiceRoomViewTest,
  type VoiceRoomViewTestContext,
} from "./voice-room-view-test-harness";

describe("VoiceRoomView participant status indicators", () => {
  let context: VoiceRoomViewTestContext;

  beforeEach(() => {
    useRemoteParticipantAudioPreferenceStore.setState({ preferencesByAccount: {} });
    context = setupVoiceRoomViewTest();
  });

  afterEach(async () => {
    await teardownVoiceRoomViewTest(context);
  });

  it("renders both muted and deafened icons on the local tile when deafened", async () => {
    const room = baseRoom({});
    const session = makeSession(room.room_id);
    session.isMuted = false;
    session.isDeafened = true;
    session.participantMuteStates = {
      "@me:example.com:ME_DEVICE": true,
      "@alice:example.com:ALICE_DEVICE": true,
    };
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: { status: "success", data: session },
    });

    await renderVoiceRoomView(context, room.room_id);

    const meTile = context.container.querySelector('[role="button"][aria-label="Me"]');
    expect(meTile?.querySelector('[data-slot="voice-participant-muted"]')).not.toBeNull();
    expect(meTile?.querySelector('[data-slot="voice-participant-deafened"]')).not.toBeNull();
    expect(meTile?.querySelector('[data-slot="voice-participant-muted"]')?.className).toContain("text-destructive");
    expect(meTile?.querySelector('[data-slot="voice-participant-deafened"]')?.className).toContain("text-destructive");

    const aliceTile = context.container.querySelector('[role="button"][aria-label="Alice"]');
    expect(aliceTile?.querySelector('[data-slot="voice-participant-muted"]')).not.toBeNull();
    expect(aliceTile?.querySelector('[data-slot="voice-participant-deafened"]')).toBeNull();

    const muteButton = context.container.querySelector('button[aria-label="Mute"]');
    const deafenButton = context.container.querySelector('button[aria-label="Deafen"]');
    expect(muteButton?.getAttribute("aria-pressed")).toBe("true");
    expect(deafenButton?.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows a LIVE badge on the local tile when native camera is active without a local video track", async () => {
    const room = baseRoom({});
    const session = makeSession(room.room_id);
    session.isCameraSharing = true;
    session.videoPublications = [
      {
        participantIdentity: "@me:example.com:ME_DEVICE",
        trackSid: "local-camera",
        source: Track.Source.Camera,
      },
    ];
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: { status: "success", data: session },
    });

    await renderVoiceRoomView(context, room.room_id);

    const meTile = context.container.querySelector('[role="button"][aria-label="Me"]');
    const liveBadge = meTile?.querySelector('[data-slot="voice-participant-live"]');
    expect(liveBadge).not.toBeNull();
    expect(liveBadge?.textContent).toBe("LIVE");
    expect(liveBadge?.getAttribute("aria-label")).toBe("Camera on");
    expect(liveBadge?.className).toContain("bottom-3");
    expect(liveBadge?.className).toContain("right-3");
    expect(meTile?.textContent).not.toContain("Camera");
  });

  it("renders a muted-color icon on a remote tile when locally muted, prefers red when also remotely muted, and never marks self locally muted", async () => {
    const room = baseRoom({});
    const session = makeSession(room.room_id);
    session.participants = [
      "@me:example.com:ME_DEVICE",
      "@alice:example.com:ALICE_DEVICE",
      "@bob:example.com:BOB_DEVICE",
    ];
    session.participantUserIds = {
      "@me:example.com:ME_DEVICE": "@me:example.com",
      "@alice:example.com:ALICE_DEVICE": "@alice:example.com",
      "@bob:example.com:BOB_DEVICE": "@bob:example.com",
    };
    session.participantMuteStates = {
      "@me:example.com:ME_DEVICE": false,
      "@alice:example.com:ALICE_DEVICE": false,
      "@bob:example.com:BOB_DEVICE": true,
    };
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted(room.client_id, "@me:example.com", true);
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted(room.client_id, "@alice:example.com", true);
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted(room.client_id, "@bob:example.com", true);
    bridgeMocks.getRoomMembers.mockResolvedValue([
      {
        user_id: "@me:example.com",
        display_name: "Me",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@alice:example.com",
        display_name: "Alice",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
      {
        user_id: "@bob:example.com",
        display_name: "Bob",
        avatar_url: null,
        role: MemberRole.Member,
        presence: MemberPresence.Online,
      },
    ]);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: { status: "success", data: session },
    });

    await renderVoiceRoomView(context, room.room_id);

    const meTile = context.container.querySelector('[role="button"][aria-label="Me"]');
    expect(meTile).not.toBeNull();
    expect(meTile?.querySelector('[data-slot="voice-participant-muted"]')).toBeNull();

    const aliceTile = context.container.querySelector('[role="button"][aria-label="Alice"]');
    expect(aliceTile).not.toBeNull();
    const localMuted = aliceTile?.querySelector('[data-slot="voice-participant-muted"]');
    expect(localMuted).not.toBeNull();
    expect(localMuted?.getAttribute("data-mute-scope")).toBe("local");
    expect(localMuted?.getAttribute("aria-label")).toBe("Locally muted");
    expect(localMuted?.className).toContain("text-muted-foreground");
    expect(localMuted?.className).not.toContain("text-destructive");

    const bobTile = context.container.querySelector('[role="button"][aria-label="Bob"]');
    expect(bobTile).not.toBeNull();
    const remoteMuted = bobTile?.querySelector('[data-slot="voice-participant-muted"]');
    expect(remoteMuted).not.toBeNull();
    expect(remoteMuted?.getAttribute("data-mute-scope")).toBe("remote");
    expect(remoteMuted?.getAttribute("aria-label")).toBe("Muted");
    expect(remoteMuted?.className).toContain("text-destructive");
    expect(remoteMuted?.className).not.toContain("text-muted-foreground");
  });

  it("renders a muted-color local mute icon on StripTile when another participant is spotlighted", async () => {
    const room = baseRoom({});
    const session = makeSession(room.room_id);
    const screenTrack = makeVideoTrack(
      "me-screen",
      Track.Source.ScreenShare,
      "@me:example.com:ME_DEVICE",
    );
    session.videoTracks = [screenTrack.value];
    session.videoPublications = [
      {
        participantIdentity: "@me:example.com:ME_DEVICE",
        trackSid: "me-screen",
        source: Track.Source.ScreenShare,
      },
    ];
    session.participantMuteStates = {
      "@me:example.com:ME_DEVICE": false,
      "@alice:example.com:ALICE_DEVICE": false,
    };
    useRemoteParticipantAudioPreferenceStore
      .getState()
      .setMuted(room.client_id, "@alice:example.com", true);
    useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
    useVoiceStore.setState({
      joinState: { status: "success", data: session },
    });

    await renderVoiceRoomView(context, room.room_id);

    const aliceStripTile = context.container.querySelector('[role="button"][aria-label="Alice"]');
    const localMuted = aliceStripTile?.querySelector('[data-slot="voice-participant-muted"]');
    expect(localMuted).not.toBeNull();
    expect(localMuted?.getAttribute("data-mute-scope")).toBe("local");
    expect(localMuted?.className).toContain("text-muted-foreground");
    expect(localMuted?.className).not.toContain("text-destructive");
  });
});
