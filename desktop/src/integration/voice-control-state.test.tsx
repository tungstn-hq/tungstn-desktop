// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CollapsedVoiceControls } from "@/features/room-list/components/left-panel-footer/collapsed-voice-controls";
import { VoiceSessionControls } from "@/features/room-list/components/left-panel-footer/voice-session-controls";
import type { VoiceSession } from "@/features/voice/model/voice-types";
import { VoiceRoomControlOverlay } from "@/features/voice/components/voice-room-overlays";

const session: VoiceSession = {
    sessionId: "fixture", roomId: "!fixture:example.org", clientId: "fixture", liveKitServerUrl: "",
    isMuted: true, isDeafened: true, isPushToTalkEnabled: false, isPushToTalkActive: false,
    isTransmitting: false, e2eeRequired: false, e2eeEnabled: false, e2eeSetup: false,
    e2eeKeyId: null, e2eeAuthority: null, e2eeVerificationRequired: false, e2eeError: null,
    participants: [], participantUserIds: {}, activeSpeakers: [], participantMuteStates: {},
    isCameraSharing: true, isCameraSharingPending: false, isScreenSharing: true,
    isScreenSharingPending: false, mediaError: null, videoPublications: [], videoTracks: [], audioTracks: [],
};

describe("Voice control state", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(async () => {
        await act(async () => { root.unmount(); });
        container.remove();
    });

    function collapsedProps(): ComponentProps<typeof CollapsedVoiceControls> {
        return {
            session, visible: true, onLeaveCall: vi.fn(), onChangeScreenShareSettings: vi.fn(),
            onOpenVoiceSettings: vi.fn(), onStopCamera: vi.fn(), onStopScreenShare: vi.fn(),
            onToggleCamera: vi.fn(), onToggleDeafened: vi.fn(), onToggleMuted: vi.fn(), onToggleScreenShare: vi.fn(),
        };
    }

    it("exposes mute toggles and active camera/share menus, and moves focus before hiding", async () => {
        const props = collapsedProps();
        const render = (visible: boolean) => root.render(createElement("div", {},
            createElement("button", { "data-left-panel-avatar-trigger": true }, "User menu"),
            createElement(CollapsedVoiceControls, { ...props, visible }),
        ));
        await act(async () => { render(true); });
        const mute = container.querySelector<HTMLButtonElement>('button[aria-label="Mute"]')!;
        expect(mute.getAttribute("aria-pressed")).toBe("true");
        expect(container.querySelector('button[aria-label="Deafen"]')?.getAttribute("aria-pressed")).toBe("true");
        const camera = container.querySelector<HTMLButtonElement>('button[aria-label="Camera options"]')!;
        const screen = container.querySelector<HTMLButtonElement>('button[aria-label="Screen share options"]')!;
        for (const trigger of [camera, screen]) {
            expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
            expect(trigger.getAttribute("aria-pressed")).toBeNull();
        }
        await act(async () => { mute.click(); });
        expect(props.onToggleMuted).toHaveBeenCalledTimes(1);
        await act(async () => { mute.focus(); render(false); });
        expect(mute.closest("[inert]")).not.toBeNull();
        expect(document.activeElement).toBe(container.querySelector("[data-left-panel-avatar-trigger]"));
    });

    it.each(["Camera options", "Screen share options"])("closes the portaled %s menu before hiding", async (label) => {
        const props = collapsedProps();
        const render = (visible: boolean) => root.render(createElement("div", {},
            createElement("button", { "data-left-panel-avatar-trigger": true }, "User menu"),
            createElement(CollapsedVoiceControls, { ...props, visible }),
        ));
        await act(async () => { render(true); });
        const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
        await act(async () => {
            trigger.focus();
            trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        });
        const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
        expect(menu).not.toBeNull();
        menu.querySelector<HTMLElement>('[role="menuitem"]')!.focus();
        await act(async () => { render(false); });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
        expect(document.querySelector('[role="menu"]')).toBeNull();
        expect(document.activeElement).toBe(container.querySelector("[data-left-panel-avatar-trigger]"));
        await act(async () => { render(true); });
        expect(trigger.getAttribute("aria-expanded")).toBe("false");
    });

    it("keeps pending controls named and disabled until a recoverable failure clears", async () => {
        const props = collapsedProps();
        const pendingSession = { ...session, isCameraSharing: false, isScreenSharing: false, isCameraSharingPending: true, isScreenSharingPending: true };
        await act(async () => { root.render(createElement(CollapsedVoiceControls, { ...props, session: pendingSession })); });
        const camera = container.querySelector<HTMLButtonElement>('button[aria-label="Start camera"]')!;
        const share = container.querySelector<HTMLButtonElement>('button[aria-label="Share screen"]')!;
        expect(camera.disabled).toBe(true);
        expect(share.disabled).toBe(true);
        await act(async () => { camera.click(); share.click(); });
        expect(props.onToggleCamera).not.toHaveBeenCalled();
        expect(props.onToggleScreenShare).not.toHaveBeenCalled();
        await act(async () => { root.render(createElement(CollapsedVoiceControls, {
            ...props, session: { ...pendingSession, isCameraSharingPending: false, isScreenSharingPending: false, mediaError: "Device unavailable" },
        })); });
        expect(camera.disabled).toBe(false);
        await act(async () => { camera.click(); });
        expect(props.onToggleCamera).toHaveBeenCalledTimes(1);
    });

    it("uses the same toggle/menu semantics in expanded and in-room layouts", async () => {
        await act(async () => { root.render(createElement(VoiceSessionControls, { session, onOpenVoiceSettings: vi.fn() })); });
        expect(container.querySelector('button[aria-label="Mute"]')?.getAttribute("aria-pressed")).toBe("true");
        expect(container.querySelector('button[aria-label="Camera options"]')?.getAttribute("aria-haspopup")).toBe("menu");
        await act(async () => { root.render(createElement(VoiceRoomControlOverlay, {
            localMuted: true, isDeafened: true, isCameraSharing: true, isCameraSharingPending: false,
            isScreenSharing: true, isScreenSharingPending: false, mediaError: null, focusedStopWatchingStream: null,
            onToggleMute: vi.fn(), onToggleDeafen: vi.fn(), onToggleCamera: vi.fn(), onToggleScreenShare: vi.fn(),
            onChangeScreenShareSettings: vi.fn(), onOpenVoiceSettings: vi.fn(), onStopScreenShare: vi.fn(),
            onLeave: vi.fn(), onStopWatchingFocusedStream: vi.fn(),
        })); });
        expect(container.querySelector('button[aria-label="Mute"]')?.getAttribute("aria-pressed")).toBe("true");
        const camera = container.querySelector('button[aria-label="Camera options"]');
        expect(camera?.getAttribute("aria-haspopup")).toBe("menu");
        expect(camera?.getAttribute("aria-pressed")).toBeNull();
    });

    it("colors mute and deafen pill icons and device menus with the destructive token only when active", async () => {
        const unmutedSession = { ...session, isMuted: false, isDeafened: false };

        await act(async () => { root.render(createElement(VoiceSessionControls, { session, onOpenVoiceSettings: vi.fn() })); });
        for (const label of ["Mute", "Choose input device", "Deafen", "Choose output device"]) {
            const btn = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
            expect(btn.className).toContain("text-destructive");
            expect(btn.className).toContain("bg-secondary");
        }
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Camera options"]')!.className).not.toContain("text-destructive");
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Screen share options"]')!.className).not.toContain("text-destructive");

        await act(async () => { root.render(createElement(VoiceSessionControls, { session: unmutedSession, onOpenVoiceSettings: vi.fn() })); });
        for (const label of ["Mute", "Choose input device", "Deafen", "Choose output device"]) {
            expect(container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.className).not.toContain("text-destructive");
        }

        await act(async () => { root.render(createElement(VoiceRoomControlOverlay, {
            localMuted: true, isDeafened: true, isCameraSharing: true, isCameraSharingPending: false,
            isScreenSharing: true, isScreenSharingPending: false, mediaError: null, focusedStopWatchingStream: null,
            onToggleMute: vi.fn(), onToggleDeafen: vi.fn(), onToggleCamera: vi.fn(), onToggleScreenShare: vi.fn(),
            onChangeScreenShareSettings: vi.fn(), onOpenVoiceSettings: vi.fn(), onStopScreenShare: vi.fn(),
            onLeave: vi.fn(), onStopWatchingFocusedStream: vi.fn(),
        })); });
        for (const label of ["Mute", "Choose input device", "Deafen", "Choose output device"]) {
            const btn = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
            expect(btn.className).toContain("text-destructive");
            expect(btn.className).toContain("bg-secondary");
        }
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Camera options"]')!.className).not.toContain("text-destructive");

        await act(async () => { root.render(createElement(VoiceRoomControlOverlay, {
            localMuted: false, isDeafened: false, isCameraSharing: false, isCameraSharingPending: false,
            isScreenSharing: false, isScreenSharingPending: false, mediaError: null, focusedStopWatchingStream: null,
            onToggleMute: vi.fn(), onToggleDeafen: vi.fn(), onToggleCamera: vi.fn(), onToggleScreenShare: vi.fn(),
            onChangeScreenShareSettings: vi.fn(), onOpenVoiceSettings: vi.fn(), onStopScreenShare: vi.fn(),
            onLeave: vi.fn(), onStopWatchingFocusedStream: vi.fn(),
        })); });
        for (const label of ["Mute", "Choose input device", "Deafen", "Choose output device"]) {
            expect(container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.className).not.toContain("text-destructive");
        }

        await act(async () => { root.render(createElement(CollapsedVoiceControls, collapsedProps())); });
        for (const label of ["Mute", "Deafen"]) {
            const btn = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
            expect(btn.className).toContain("text-destructive");
            expect(btn.className).toContain("bg-secondary");
        }
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Camera options"]')!.className).not.toContain("text-destructive");

        await act(async () => { root.render(createElement(CollapsedVoiceControls, { ...collapsedProps(), session: unmutedSession })); });
        for (const label of ["Mute", "Deafen"]) {
            expect(container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.className).not.toContain("text-destructive");
        }
    });
});
