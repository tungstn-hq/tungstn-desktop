// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useSoundboardAudioPreferenceStore } from "../state/soundboard-audio-preferences";
import { useSoundboardStore } from "../state/soundboard-store";
import { SoundboardAvatarToast } from "./soundboard-avatar-toast";

describe("SoundboardAvatarToast", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useSoundboardStore.getState().reset();
    useSoundboardAudioPreferenceStore.setState({
      masterVolume: 100,
      isMuted: false,
      mutedSendersByAccount: {},
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useSoundboardStore.getState().reset();
  });

  it("renders emoji and display body when an active toast matches sender", async () => {
    useSoundboardStore.setState({
      activeToasts: [
        {
          playId: "play-1",
          clientId: "client-1",
          sessionId: "sess-1",
          roomId: "!room:example.org",
          senderUserId: "@alice:example.org",
          senderIdentity: "@alice:example.org:DEV1",
          mxc: "mxc://example.org/airhorn",
          shortcode: "airhorn",
          body: "Airhorn",
          emoji: "🎺",
          emojiUrl: null,
          startedAtMs: 1000,
          expiresAtMs: 5000,
          isLocal: false,
        },
      ],
    });

    await act(async () => {
      root.render(
        <SoundboardAvatarToast
          clientId="client-1"
          senderUserId="@alice:example.org"
          sessionId="sess-1"
          variant="tile"
        />,
      );
    });

    const toastEl = container.querySelector('[data-slot="soundboard-avatar-toast"]');
    expect(toastEl).not.toBeNull();
    expect(toastEl?.textContent).toContain("🎺");
    expect(toastEl?.textContent).toContain("Airhorn");
    expect(toastEl?.getAttribute("data-soundboard-muted")).toBe("false");
    expect(
      container.querySelector('[data-slot="soundboard-muted-indicator"]'),
    ).toBeNull();
  });

  it("still renders as visual-only with muted indicator when master soundboard is muted", async () => {
    useSoundboardAudioPreferenceStore.getState().setMuted(true);
    useSoundboardStore.setState({
      activeToasts: [
        {
          playId: "play-2",
          clientId: "client-1",
          sessionId: "sess-1",
          roomId: "!room:example.org",
          senderUserId: "@bob:example.org",
          senderIdentity: "@bob:example.org:DEV1",
          mxc: "mxc://example.org/rimshot",
          shortcode: "rimshot",
          body: "Rimshot",
          emoji: "🥁",
          emojiUrl: null,
          startedAtMs: 1000,
          expiresAtMs: 5000,
          isLocal: false,
        },
      ],
    });

    await act(async () => {
      root.render(
        <SoundboardAvatarToast
          clientId="client-1"
          senderUserId="@bob:example.org"
          sessionId="sess-1"
          variant="compact"
        />,
      );
    });

    const toastEl = container.querySelector('[data-slot="soundboard-avatar-toast"]');
    expect(toastEl).not.toBeNull();
    expect(toastEl?.textContent).toContain("Rimshot");
    expect(toastEl?.getAttribute("data-soundboard-muted")).toBe("true");
    expect(
      container.querySelector('[data-slot="soundboard-muted-indicator"]'),
    ).not.toBeNull();
  });

  it("renders visual-only muted indicator when per-sender soundboard mute is active", async () => {
    useSoundboardAudioPreferenceStore
      .getState()
      .setSenderMuted("client-1", "@carol:example.org", true);
    useSoundboardStore.setState({
      activeToasts: [
        {
          playId: "play-3",
          clientId: "client-1",
          sessionId: "sess-1",
          roomId: "!room:example.org",
          senderUserId: "@carol:example.org",
          senderIdentity: "@carol:example.org:DEV1",
          mxc: "mxc://example.org/applause",
          shortcode: "applause",
          body: "Applause",
          emoji: "👏",
          emojiUrl: null,
          startedAtMs: 1000,
          expiresAtMs: 5000,
          isLocal: false,
        },
      ],
    });

    await act(async () => {
      root.render(
        <SoundboardAvatarToast
          clientId="client-1"
          senderUserId="@carol:example.org"
          sessionId="sess-1"
          variant="tile"
        />,
      );
    });

    const toastEl = container.querySelector('[data-slot="soundboard-avatar-toast"]');
    expect(toastEl?.getAttribute("data-soundboard-muted")).toBe("true");
    expect(
      container.querySelector('[data-slot="soundboard-muted-indicator"]'),
    ).not.toBeNull();
  });

  it("does not render when sessionId does not match", async () => {
    useSoundboardStore.setState({
      activeToasts: [
        {
          playId: "play-4",
          clientId: "client-1",
          sessionId: "sess-other",
          roomId: "!room:example.org",
          senderUserId: "@alice:example.org",
          senderIdentity: "@alice:example.org:DEV1",
          mxc: "mxc://example.org/airhorn",
          shortcode: "airhorn",
          body: "Airhorn",
          emoji: "🎺",
          emojiUrl: null,
          startedAtMs: 1000,
          expiresAtMs: 5000,
          isLocal: false,
        },
      ],
    });

    await act(async () => {
      root.render(
        <SoundboardAvatarToast
          clientId="client-1"
          senderUserId="@alice:example.org"
          sessionId="sess-current"
          variant="tile"
        />,
      );
    });

    expect(
      container.querySelector('[data-slot="soundboard-avatar-toast"]'),
    ).toBeNull();
  });

  it("never renders when sessionId is null/empty or when roomId does not match", async () => {
    useSoundboardStore.setState({
      activeToasts: [
        {
          playId: "play-5",
          clientId: "client-1",
          sessionId: "sess-room-a",
          roomId: "!room-a:example.org",
          senderUserId: "@alice:example.org",
          senderIdentity: "@alice:example.org:DEV1",
          mxc: "mxc://example.org/airhorn",
          shortcode: "airhorn",
          body: "Airhorn",
          emoji: "🎺",
          emojiUrl: null,
          startedAtMs: 1000,
          expiresAtMs: 5000,
          isLocal: false,
        },
      ],
    });

    await act(async () => {
      root.render(
        <SoundboardAvatarToast
          clientId="client-1"
          senderUserId="@alice:example.org"
          sessionId={null}
          roomId="!room-b:example.org"
          variant="compact"
        />,
      );
    });
    expect(
      container.querySelector('[data-slot="soundboard-avatar-toast"]'),
    ).toBeNull();

    await act(async () => {
      root.render(
        <SoundboardAvatarToast
          clientId="client-1"
          senderUserId="@alice:example.org"
          sessionId="sess-room-a"
          roomId="!room-b:example.org"
          variant="compact"
        />,
      );
    });
    expect(
      container.querySelector('[data-slot="soundboard-avatar-toast"]'),
    ).toBeNull();
  });

  it("shows visual-only muted indicator when matched only by senderIdentity before senderUserId resolves", async () => {
    useSoundboardAudioPreferenceStore
      .getState()
      .setSenderMuted("client-1", "@dave:example.org", true);
    useSoundboardStore.setState({
      activeToasts: [
        {
          playId: "play-6",
          clientId: "client-1",
          sessionId: "sess-1",
          roomId: "!room:example.org",
          senderUserId: "@dave:example.org",
          senderIdentity: "@dave:example.org:DEV1",
          mxc: "mxc://example.org/horn",
          shortcode: "horn",
          body: "Horn",
          emoji: "📯",
          emojiUrl: null,
          startedAtMs: 1000,
          expiresAtMs: 5000,
          isLocal: false,
        },
      ],
    });

    await act(async () => {
      root.render(
        <SoundboardAvatarToast
          clientId="client-1"
          senderUserId={null}
          senderIdentity="@dave:example.org:DEV1"
          sessionId="sess-1"
          variant="tile"
        />,
      );
    });

    const toastEl = container.querySelector('[data-slot="soundboard-avatar-toast"]');
    expect(toastEl).not.toBeNull();
    expect(toastEl?.getAttribute("data-soundboard-muted")).toBe("true");
    expect(
      container.querySelector('[data-slot="soundboard-muted-indicator"]'),
    ).not.toBeNull();
  });
});
