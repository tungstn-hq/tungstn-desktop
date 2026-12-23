// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemberPresence, MemberRole, type MemberInfo } from "@/core/types";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { ParticipantContextMenu, type VoiceParticipantMenuContext } from "./participant-context-menu";

const bridgeMocks = vi.hoisted(() => ({
  createDirectMessage: vi.fn(),
  setRoomUserPowerLevel: vi.fn(),
  writeClipboardText: vi.fn(),
  copyError: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  createDirectMessage: bridgeMocks.createDirectMessage,
  setRoomUserPowerLevel: bridgeMocks.setRoomUserPowerLevel,
}));

vi.mock("@/lib/clipboard", () => ({
  writeClipboardText: bridgeMocks.writeClipboardText,
}));

vi.mock("sonner", () => ({ toast: { error: bridgeMocks.copyError, success: vi.fn() } }));

const alice: MemberInfo = {
  user_id: "@alice:example.com",
  display_name: "Alice",
  avatar_url: null,
  role: MemberRole.Member,
  presence: MemberPresence.Online,
  power_level: 0,
  is_creator: false,
};

describe("ParticipantContextMenu", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    bridgeMocks.createDirectMessage.mockReset();
    bridgeMocks.setRoomUserPowerLevel.mockReset();
    bridgeMocks.writeClipboardText.mockReset();
    bridgeMocks.copyError.mockReset();
    useIgnoredUsersStore.getState().reset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.querySelectorAll("[data-radix-popper-content-wrapper]").forEach((node) => node.remove());
  });

  it("consumes a rejected context-menu copy and shows a localized error", async () => {
    let reject!: (error: Error) => void;
    bridgeMocks.writeClipboardText.mockReturnValue(new Promise<void>((_done, fail) => { reject = fail; }));
    await renderMenu(root, alice);
    await openMenu();
    await act(async () => menuItem("Copy User MXID")!.click());
    expect(bridgeMocks.writeClipboardText).toHaveBeenCalledWith(alice.user_id);
    expect(bridgeMocks.copyError).not.toHaveBeenCalled();
    await act(async () => reject(new Error("private contents")));
    expect(bridgeMocks.copyError).toHaveBeenCalledExactlyOnceWith("Could not copy to clipboard. Please try again.");
  });

  it("shows common remote-member actions without voice controls", async () => {
    await renderMenu(root, alice);
    await openMenu();

    expect(menuText()).toContain("Open DM");
    expect(menuText()).toContain("Copy User MXID");
    expect(menuText()).toContain("Ignore user");
    expect(menuText()).not.toContain("Volume");
    expect(menuText()).not.toContain("Mute");
    expect(menuText()).not.toContain("Change role");
  });

  it("renders remote voice volume first and checked mute state", async () => {
    const voice: VoiceParticipantMenuContext = {
      kind: "remote",
      available: true,
      muted: true,
      volumePercent: 42,
      setMuted: vi.fn(),
      setVolumePercent: vi.fn(),
    };
    await renderMenu(root, alice, voice, true);
    await openMenu();

    const text = menuText();
    expect(text.indexOf("Volume")).toBeLessThan(text.indexOf("Open DM"));
    expect(text).toContain("42%");
    expect(text).toContain("Change role");
    expect(menuItem("Mute")?.getAttribute("data-state")).toBe("checked");
  });

  it("shows microphone controls but no DM or ignore action for self", async () => {
    const voice: VoiceParticipantMenuContext = {
      kind: "self",
      available: true,
      muted: true,
      deafened: false,
      setMuted: vi.fn(),
      setDeafened: vi.fn(),
    };
    await renderMenu(root, alice, voice, false, alice.user_id);
    await openMenu();

    expect(menuText()).toContain("Mute");
    expect(menuText()).toContain("Deafen");
    expect(menuText()).toContain("Copy User MXID");
    expect(menuText()).not.toContain("Open DM");
    expect(menuText()).not.toContain("Ignore user");
    expect(menuItem("Mute")?.getAttribute("data-state")).toBe("checked");
    expect(menuItem("Deafen")?.getAttribute("data-state")).toBe("unchecked");
    expect(menuItem("Deafen")?.querySelector(".lucide-headphone-off")).not.toBeNull();
  });

  it("focuses and adjusts remote volume from the keyboard without closing the menu", async () => {
    const setVolumePercent = vi.fn();
    const voice: VoiceParticipantMenuContext = {
      kind: "remote",
      available: true,
      muted: false,
      volumePercent: 42,
      setMuted: vi.fn(),
      setVolumePercent,
    };
    await renderMenu(root, alice, voice);
    await openMenu();

    const volumeItem = menuItem("Volume");
    expect(volumeItem?.getAttribute("aria-label")).toContain("press Enter to adjust");
    await act(async () => {
      volumeItem?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Enter",
      }));
    });

    const slider = document.activeElement as HTMLElement | null;
    expect(slider?.getAttribute("role")).toBe("slider");
    expect(slider?.getAttribute("aria-valuemin")).toBe("0");
    expect(slider?.getAttribute("aria-valuemax")).toBe("100");
    expect(slider?.getAttribute("aria-valuenow")).toBe("42");

    await act(async () => {
      slider?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowRight",
      }));
    });

    expect(setVolumePercent).toHaveBeenCalledWith(43);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("disables both self controls while a voice command is pending", async () => {
    const voice: VoiceParticipantMenuContext = {
      kind: "self",
      available: true,
      disabled: true,
      muted: false,
      deafened: false,
      setMuted: vi.fn(),
      setDeafened: vi.fn(),
    };
    await renderMenu(root, alice, voice, false, alice.user_id);
    await openMenu();

    expect(menuItem("Mute")?.hasAttribute("data-disabled")).toBe(true);
    expect(menuItem("Deafen")?.hasAttribute("data-disabled")).toBe(true);
  });

  it("renders a secondary capture-audio slider and stream mute toggle when capture audio is active", async () => {
    const setCaptureVolumePercent = vi.fn();
    const setCaptureMuted = vi.fn();
    const voice: VoiceParticipantMenuContext = {
      kind: "remote",
      available: true,
      muted: false,
      volumePercent: 80,
      setMuted: vi.fn(),
      setVolumePercent: vi.fn(),
      captureAudio: {
        available: true,
        muted: true,
        volumePercent: 35,
        sourceKind: "screen_share",
        setMuted: setCaptureMuted,
        setVolumePercent: setCaptureVolumePercent,
      },
    };
    await renderMenu(root, alice, voice);
    await openMenu();

    const text = menuText();
    expect(text).toContain("Volume");
    expect(text).toContain("80%");
    expect(text).toContain("Stream volume");
    expect(text).toContain("35%");
    expect(menuItem("Mute stream")?.getAttribute("data-state")).toBe("checked");

    const streamVolumeItem = menuItem("Stream volume");
    expect(streamVolumeItem?.querySelector(".lucide-screen-share")).not.toBeNull();
    await act(async () => {
      streamVolumeItem?.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        key: "ArrowRight",
      }));
    });
    expect(setCaptureVolumePercent).toHaveBeenCalledWith(36);

    await act(async () => {
      menuItem("Mute stream")?.click();
    });
    expect(setCaptureMuted).toHaveBeenCalledWith(false);
  });

  it("uses the camera icon for capture-device audio when only a camera stream is active", async () => {
    const voice: VoiceParticipantMenuContext = {
      kind: "remote",
      available: true,
      muted: false,
      volumePercent: 100,
      setMuted: vi.fn(),
      setVolumePercent: vi.fn(),
      captureAudio: {
        available: true,
        muted: false,
        volumePercent: 60,
        sourceKind: "camera",
        setMuted: vi.fn(),
        setVolumePercent: vi.fn(),
      },
    };
    await renderMenu(root, alice, voice);
    await openMenu();

    const streamVolumeItem = menuItem("Stream volume");
    expect(streamVolumeItem?.querySelector(".lucide-video")).not.toBeNull();
  });

  it("omits secondary capture-audio controls when the participant is not sharing capture audio", async () => {
    const voice: VoiceParticipantMenuContext = {
      kind: "remote",
      available: true,
      muted: false,
      volumePercent: 100,
      setMuted: vi.fn(),
      setVolumePercent: vi.fn(),
    };
    await renderMenu(root, alice, voice);
    await openMenu();

    expect(menuText()).toContain("Volume");
    expect(menuText()).not.toContain("Stream volume");
    expect(menuText()).not.toContain("Mute stream");
  });

  it("renders Mute soundboard checkbox for remote participants when callback is provided", async () => {
    const onSetSoundboardMuted = vi.fn();
    const voice: VoiceParticipantMenuContext = {
      kind: "remote",
      available: true,
      muted: false,
      volumePercent: 100,
      setMuted: vi.fn(),
      setVolumePercent: vi.fn(),
      soundboardMuted: false,
      onSetSoundboardMuted,
    };
    await renderMenu(root, alice, voice);
    await openMenu();

    const item = menuItem("Mute soundboard");
    expect(item).toBeDefined();
    expect(item?.getAttribute("data-state")).toBe("unchecked");

    await act(async () => {
      item?.click();
    });
    expect(onSetSoundboardMuted).toHaveBeenCalledWith(true);
  });
});

async function renderMenu(
  root: Root,
  member: MemberInfo,
  voice?: VoiceParticipantMenuContext,
  canChangeRole = false,
  ownUserId = "@me:example.com",
) {
  await act(async () => {
    root.render(createElement(
      ParticipantContextMenu,
      {
        target: {
          clientId: "client-1",
          userId: member.user_id,
          displayName: member.display_name,
          ownUserId,
          roleChange: canChangeRole
            ? {
              roomId: "!room:example.com",
              currentLevel: member.power_level ?? 0,
              actorLevel: 100,
              actorIsCreator: false,
              options: [
                { key: "level:100", level: 100, name: "Administrator", color: null, icon: null, builtInIcon: "crown", isCreator: false, isFallback: true },
                { key: "level:50", level: 50, name: "Moderator", color: null, icon: null, builtInIcon: "gavel", isCreator: false, isFallback: true },
                { key: "level:0", level: 0, name: "Member", color: null, icon: null, builtInIcon: "user", isCreator: false, isFallback: true },
              ],
            }
            : undefined,
        },
        voice,
        children: createElement("button", { type: "button" }, "Alice"),
      },
    ));
  });
}

async function openMenu() {
  const trigger = document.body.querySelector("button");
  await act(async () => {
    trigger?.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      button: 2,
      clientX: 12,
      clientY: 12,
    }));
  });
  await vi.waitFor(() => expect(document.body.querySelector('[role="menu"]')).not.toBeNull());
}

function menuText(): string {
  return document.body.querySelector('[role="menu"]')?.textContent ?? "";
}

function menuItem(label: string): HTMLElement | undefined {
  return Array.from(document.body.querySelectorAll<HTMLElement>(
    '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
  )).find((entry) => entry.textContent?.includes(label));
}
