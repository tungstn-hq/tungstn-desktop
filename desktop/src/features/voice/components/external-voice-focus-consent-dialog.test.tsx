// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import { useRoomStore } from "@/stores/room-store";
import {
  bridgeMocks,
  nativeJoinResult,
  roomSummary,
  setupVoiceStoreTest,
} from "../state/voice-store-test-helpers";
import { useTrustedVoiceFocusStore } from "../state/trusted-voice-focus-store";
import { useVoiceStore } from "../state/voice-store";
import { ExternalVoiceFocusConsentDialog } from "./external-voice-focus-consent-dialog";

describe("ExternalVoiceFocusConsentDialog & federated focus consent flow", () => {
  setupVoiceStoreTest();

  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useRoomStore.setState({
      rooms: [
        roomSummary({
          client_id: "bimmy@matrix.tungstn.io",
          room_id: "!stinkhoek:matrix.tungstn.io",
          display_name: "De Stinkhoek",
        }),
      ],
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function mountDialog() {
    await act(async () => {
      root.render(createElement(ExternalVoiceFocusConsentDialog));
    });
  }

  function externalPeerResolution(
    origin = "https://livekit-jwt.call.matrix.org",
    userId = "@garboetlr:matrix.org",
  ) {
    return {
      focus_origin: origin,
      focus_url: origin,
      own_focus_origin: "https://livekit.tungstn.io",
      source: "active_call_member" as const,
      source_user_id: userId,
      source_server_name: "matrix.org",
      requires_consent: true,
    };
  }

  function findDialogButton(label: string): HTMLButtonElement | undefined {
    return Array.from(document.body.querySelectorAll("button")).find((button) =>
      button.textContent?.includes(label),
    );
  }

  it("prompts before joining an external peer focus and aborts cleanly on Cancel without calling joinRoomVoice", async () => {
    bridgeMocks.resolveRoomVoiceFocus.mockResolvedValue(externalPeerResolution());
    await mountDialog();

    const joinPromise = useVoiceStore
      .getState()
      .joinRoom("bimmy@matrix.tungstn.io", "!stinkhoek:matrix.tungstn.io");

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("https://livekit-jwt.call.matrix.org");
    });
    expect(document.body.textContent).toContain("@garboetlr:matrix.org");
    expect(document.body.textContent).toContain("OpenID");
    expect(bridgeMocks.joinRoomVoice).not.toHaveBeenCalled();

    await act(async () => {
      findDialogButton("Cancel")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await joinPromise;

    expect(bridgeMocks.joinRoomVoice).not.toHaveBeenCalled();
    expect(useVoiceStore.getState().pendingFocusConsent).toBeNull();
    expect(useVoiceStore.getState().joinState).toEqual({ status: "uninitialized" });
  });

  it("joins with approvedFocusOrigin on Join once without persisting trust", async () => {
    bridgeMocks.resolveRoomVoiceFocus.mockResolvedValue(externalPeerResolution());
    bridgeMocks.joinRoomVoice.mockResolvedValue(
      nativeJoinResult("!stinkhoek:matrix.tungstn.io", "session-ext"),
    );
    await mountDialog();

    const joinPromise = useVoiceStore
      .getState()
      .joinRoom("bimmy@matrix.tungstn.io", "!stinkhoek:matrix.tungstn.io");

    await vi.waitFor(() => {
      expect(findDialogButton("Join once")).toBeDefined();
    });

    await act(async () => {
      findDialogButton("Join once")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await joinPromise;

    expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledWith(
      "bimmy@matrix.tungstn.io",
      "!stinkhoek:matrix.tungstn.io",
      expect.any(Object),
      true,
      expect.any(Number),
      "https://livekit-jwt.call.matrix.org",
    );
    expect(
      useTrustedVoiceFocusStore
        .getState()
        .isOriginTrusted("bimmy@matrix.tungstn.io", "https://livekit-jwt.call.matrix.org"),
    ).toBe(false);
    expect(useVoiceStore.getState().joinState.status).toBe("success");
  });

  it("persists per-account trust on Always trust & join and skips prompting on future joins", async () => {
    bridgeMocks.resolveRoomVoiceFocus.mockResolvedValue(externalPeerResolution());
    bridgeMocks.joinRoomVoice.mockResolvedValue(
      nativeJoinResult("!stinkhoek:matrix.tungstn.io", "session-trusted"),
    );
    await mountDialog();

    const firstJoin = useVoiceStore
      .getState()
      .joinRoom("bimmy@matrix.tungstn.io", "!stinkhoek:matrix.tungstn.io");

    await vi.waitFor(() => {
      expect(findDialogButton("Always trust & join")).toBeDefined();
    });
    await act(async () => {
      findDialogButton("Always trust & join")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    await firstJoin;

    expect(
      useTrustedVoiceFocusStore
        .getState()
        .isOriginTrusted("bimmy@matrix.tungstn.io", "https://livekit-jwt.call.matrix.org"),
    ).toBe(true);

    await useVoiceStore.getState().leaveCall();
    bridgeMocks.joinRoomVoice.mockClear();

    await useVoiceStore
      .getState()
      .joinRoom("bimmy@matrix.tungstn.io", "!stinkhoek:matrix.tungstn.io");

    expect(useVoiceStore.getState().pendingFocusConsent).toBeNull();
    expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledWith(
      "bimmy@matrix.tungstn.io",
      "!stinkhoek:matrix.tungstn.io",
      expect.any(Object),
      true,
      expect.any(Number),
      "https://livekit-jwt.call.matrix.org",
    );
  });

  it("re-prompts if Rust rejects a stale origin with VoipExternalFocusConsentRequired", async () => {
    bridgeMocks.resolveRoomVoiceFocus
      .mockResolvedValueOnce(externalPeerResolution("https://first-focus.example.org"))
      .mockResolvedValueOnce(externalPeerResolution("https://second-focus.example.org"));
    bridgeMocks.joinRoomVoice
      .mockRejectedValueOnce(
        new CoreCommandError({
          kind: "Other",
          code: "VoipExternalFocusConsentRequired",
          matrixErrorCode: null,
          httpStatusCode: null,
          message: "External voice server requires approval before joining: https://second-focus.example.org",
        }),
      )
      .mockResolvedValueOnce(nativeJoinResult("!stinkhoek:matrix.tungstn.io", "session-second"));

    await mountDialog();

    const joinPromise = useVoiceStore
      .getState()
      .joinRoom("bimmy@matrix.tungstn.io", "!stinkhoek:matrix.tungstn.io");

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("https://first-focus.example.org");
    });
    await act(async () => {
      findDialogButton("Join once")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("https://second-focus.example.org");
    });
    await act(async () => {
      findDialogButton("Join once")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await joinPromise;

    expect(bridgeMocks.joinRoomVoice).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.joinRoomVoice).toHaveBeenLastCalledWith(
      "bimmy@matrix.tungstn.io",
      "!stinkhoek:matrix.tungstn.io",
      expect.any(Object),
      true,
      expect.any(Number),
      "https://second-focus.example.org",
    );
    expect(useVoiceStore.getState().joinState.status).toBe("success");
  });

  it("prompts mid-call when a multi-SFU peer joins from an external server, approves subscriber focus, and auto-approves trusted origins", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(
      nativeJoinResult("!stinkhoek:matrix.tungstn.io", "session-own"),
    );
    await mountDialog();

    await useVoiceStore
      .getState()
      .joinRoom("bimmy@matrix.tungstn.io", "!stinkhoek:matrix.tungstn.io");

    await act(async () => {
      useVoiceStore.getState().applyExternalFocusConsentRequired({
        client_id: "bimmy@matrix.tungstn.io",
        room_id: "!stinkhoek:matrix.tungstn.io",
        session_id: "session-own",
        focus_origin: "https://livekit-jwt.call.matrix.org",
        own_focus_origin: "https://livekit.tungstn.io",
        source_user_id: "@garboetlr:matrix.org",
        source_server_name: "matrix.org",
      });
    });

    await vi.waitFor(() => {
      expect(findDialogButton("Always trust & connect")).toBeDefined();
    });
    expect(document.body.textContent).toContain("@garboetlr:matrix.org");
    expect(bridgeMocks.approveRoomVoiceSubscriberFocus).not.toHaveBeenCalled();

    await act(async () => {
      findDialogButton("Always trust & connect")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });

    expect(bridgeMocks.approveRoomVoiceSubscriberFocus).toHaveBeenCalledWith(
      "session-own",
      "https://livekit-jwt.call.matrix.org",
    );
    expect(
      useTrustedVoiceFocusStore
        .getState()
        .isOriginTrusted("bimmy@matrix.tungstn.io", "https://livekit-jwt.call.matrix.org"),
    ).toBe(true);

    // Subsequent mid-call event for the now-trusted origin auto-approves without prompting.
    bridgeMocks.approveRoomVoiceSubscriberFocus.mockClear();
    await act(async () => {
      useVoiceStore.getState().applyExternalFocusConsentRequired({
        client_id: "bimmy@matrix.tungstn.io",
        room_id: "!stinkhoek:matrix.tungstn.io",
        session_id: "session-own",
        focus_origin: "https://livekit-jwt.call.matrix.org",
        own_focus_origin: "https://livekit.tungstn.io",
        source_user_id: "@garboetlr:matrix.org",
        source_server_name: "matrix.org",
      });
    });
    expect(useVoiceStore.getState().pendingFocusConsent).toBeNull();
    expect(bridgeMocks.approveRoomVoiceSubscriberFocus).toHaveBeenCalledWith(
      "session-own",
      "https://livekit-jwt.call.matrix.org",
    );
  });

  it("refreshes mid-call participantUserIds when a hashed LiveKit participant arrives", async () => {
    bridgeMocks.joinRoomVoice.mockResolvedValue(
      nativeJoinResult("!stinkhoek:matrix.tungstn.io", "session-hash"),
    );
    bridgeMocks.getRoomVoiceParticipants.mockResolvedValueOnce([]).mockResolvedValue([
      {
        user_id: "@garboetlr:matrix.org",
        device_id: "9A0MbHbplk",
        member_id: "@garboetlr:matrix.org:9A0MbHbplk",
        participant_identity_hints: [
          "@garboetlr:matrix.org:9A0MbHbplk",
          "hashed-henk-livekit-identity",
        ],
        created_ts: 1,
      },
    ]);

    await useVoiceStore
      .getState()
      .joinRoom("bimmy@matrix.tungstn.io", "!stinkhoek:matrix.tungstn.io");

    const baseMedia = nativeJoinResult("!stinkhoek:matrix.tungstn.io", "session-hash").media;
    useVoiceStore.getState().applyMediaSnapshot({
      ...baseMedia,
      revision: 2,
      participants: [
        ...baseMedia.participants,
        {
          id: "remote-henk",
          identity: "hashed-henk-livekit-identity",
          name: "Henk",
          local: false,
          state: "active",
          speaking: false,
          connection_quality: "excellent",
          encrypted: true,
          publications: [],
        },
      ],
    });

    await vi.waitFor(() => {
      const joinState = useVoiceStore.getState().joinState;
      expect(joinState.status).toBe("success");
      if (joinState.status === "success") {
        expect(joinState.data.participantUserIds["hashed-henk-livekit-identity"]).toBe(
          "@garboetlr:matrix.org",
        );
      }
    });
  });

  it("keeps header clearance, wrapping title, and wrapping footer buttons inside max-w-md", async () => {
    bridgeMocks.resolveRoomVoiceFocus.mockResolvedValue(externalPeerResolution());
    await mountDialog();

    const joinPromise = useVoiceStore
      .getState()
      .joinRoom("bimmy@matrix.tungstn.io", "!stinkhoek:matrix.tungstn.io");

    await vi.waitFor(() => {
      expect(findDialogButton("Always trust & join")).toBeDefined();
    });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']");
    const title = dialog?.querySelector<HTMLElement>("h2");
    const titleRow = title?.parentElement;
    const header = titleRow?.parentElement;
    const alwaysTrustBtn = findDialogButton("Always trust & join");
    const footer = alwaysTrustBtn?.parentElement;

    expect(dialog?.className).toContain("w-[calc(100vw-2rem)]");
    expect(dialog?.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog?.className).toContain("overflow-y-auto");
    expect(header?.className).toContain("pr-8");
    expect(titleRow?.className).toContain("min-w-0");
    expect(title?.className).toContain("min-w-0");
    expect(title?.className).toContain("wrap-anywhere");
    expect(footer?.className).toContain("sm:flex-wrap");
    expect(alwaysTrustBtn?.className).toContain("h-auto");
    expect(alwaysTrustBtn?.className).toContain("min-h-9");
    expect(alwaysTrustBtn?.className).toContain("whitespace-normal");

    await act(async () => {
      findDialogButton("Cancel")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await joinPromise;
  });
});
