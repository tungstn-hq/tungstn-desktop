// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { profileCache } from "@/features/profile";
import { useVoiceStore } from "@/features/voice";
import { useClientStore } from "@/stores/client-store";
import { LeftPanelFooter } from "./left-panel-footer";

const prefState = vi.hoisted(() => ({
    value: true,
    isLoading: false,
}));

const clipboardMocks = vi.hoisted(() => ({
    writeClipboardText: vi.fn(),
}));

vi.mock("@/lib/clipboard", () => ({
    writeClipboardText: clipboardMocks.writeClipboardText,
}));

vi.mock("@/hooks/use-preference", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/hooks/use-preference")>();
    return {
        ...actual,
        usePreference: () => ({
            value: prefState.value,
            setValue: vi.fn(),
            isLoading: prefState.isLoading,
            error: null,
        }),
    };
});

class MockIntersectionObserver {
    static instances: MockIntersectionObserver[] = [];
    private callback: IntersectionObserverCallback;
    private targets = new Set<Element>();

    constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
        MockIntersectionObserver.instances.push(this);
    }

    observe(target: Element) {
        this.targets.add(target);
    }

    unobserve(target: Element) {
        this.targets.delete(target);
    }

    disconnect() {
        this.targets.clear();
    }

    emit(isIntersecting: boolean) {
        const entries = [...this.targets].map((target) => ({
            target,
            isIntersecting,
            intersectionRatio: isIntersecting ? 1 : 0,
        }) as IntersectionObserverEntry);
        this.callback(entries, this as unknown as IntersectionObserver);
    }
}

describe("LeftPanelFooter", () => {
    let container: HTMLDivElement;
    let root: Root;
    const originalIntersectionObserver = globalThis.IntersectionObserver;

    beforeEach(() => {
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        prefState.value = true;
        prefState.isLoading = false;
        clipboardMocks.writeClipboardText.mockReset().mockResolvedValue(undefined);
        MockIntersectionObserver.instances = [];
        globalThis.IntersectionObserver = MockIntersectionObserver as unknown as typeof IntersectionObserver;
        profileCache.reset();
        useVoiceStore.setState({ joinState: { status: "idle" } as never });
        useClientStore.setState({
            isLoggedIn: true,
            clientIds: ["client-1"],
            activeClientId: "client-1",
            myProfile: {
                user_id: "@alice:example.org",
                device_id: "DEV1",
                display_name: "Alice",
                avatar_url: null,
                banner_url: null,
                profile_status: null,
                profile_bio: null,
                username_style: null,
                username_style_state: "absent",
                member_card_background: null,
                member_card_background_state: "absent",
            },
        });
        container = document.createElement("div");
        document.body.append(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
        globalThis.IntersectionObserver = originalIntersectionObserver;
    });

    it("renders the user's card background via MemberCardBackgroundLayer when set and enabled", async () => {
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
                url: "mxc://example.org/card-bg-1",
                animated: true,
            },
            member_card_background_state: "valid",
        });

        await act(async () => {
            root.render(
                createElement(
                    TooltipProvider,
                    null,
                    createElement(LeftPanelFooter, { onSettingsClick: vi.fn() }),
                ),
            );
        });

        await act(async () => {
            for (const observer of MockIntersectionObserver.instances) observer.emit(true);
        });

        const wrapper = container.firstElementChild as HTMLElement;
        expect(wrapper.className).not.toContain("rounded-md");
        expect(wrapper.className).not.toContain("border-input");

        const userRow = container.querySelector<HTMLElement>("[data-username-hover]")!;
        expect(userRow.className).toContain("px-3.75");
        expect(userRow.className).toContain("py-3.25");
        expect(userRow.className).toContain("group");
        expect(userRow.className).toContain("isolate");
        expect(userRow.className).toContain("overflow-hidden");

        const staticImg = userRow.querySelector<HTMLImageElement>('[data-slot="member-card-background-static"]');
        expect(staticImg).not.toBeNull();
        const scrim = userRow.querySelector<HTMLElement>('[data-slot="user-status-background-scrim"]');
        expect(scrim).not.toBeNull();
        expect(scrim?.getAttribute("aria-hidden")).toBe("true");
        expect(scrim?.className).toContain("user-status-background-scrim");
        expect(scrim?.className).toContain("inset-0");
        expect(scrim?.className).toContain("pointer-events-none");
        expect(userRow.querySelector('[data-slot="user-status-text-backdrop"]')).toBeNull();

        const copyButton = Array.from(userRow.querySelectorAll<HTMLButtonElement>("button")).find(
            (btn) => btn.textContent?.includes("@alice:example.org"),
        )!;
        const settingsButton = userRow.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
        expect(copyButton.className).toContain("text-foreground/80");
        expect(copyButton.className).not.toContain("text-muted-foreground");
        expect(settingsButton.className).toContain("user-status-action-backdrop");
        expect(settingsButton.className).not.toContain("text-muted-foreground");
        expect(userRow.querySelector('[data-slot="member-card-background-animated"]')).toBeNull();

        await act(async () => {
            userRow.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        });
        expect(userRow.querySelector('[data-slot="member-card-background-animated"]')).not.toBeNull();

        await act(async () => {
            staticImg!.dispatchEvent(new Event("error"));
        });
        expect(userRow.querySelector('[data-slot="user-status-background-scrim"]')).toBeNull();
        expect(copyButton.className).toContain("text-muted-foreground");
        expect(copyButton.className).not.toContain("text-foreground/80");
        expect(settingsButton.className).toContain("text-muted-foreground");
        expect(settingsButton.className).not.toContain("user-status-action-backdrop");
    });

    it("falls back to the default background without extra legibility chrome when no card background is set", async () => {
        profileCache.seed("client-1", {
            user_id: "@alice:example.org",
            display_name: "Alice",
            avatar_url: null,
            banner_url: null,
            profile_status: null,
            profile_bio: null,
            username_style: null,
            username_style_state: "absent",
            member_card_background: null,
            member_card_background_state: "absent",
        });

        await act(async () => {
            root.render(
                createElement(
                    TooltipProvider,
                    null,
                    createElement(LeftPanelFooter, { onSettingsClick: vi.fn() }),
                ),
            );
        });

        await act(async () => {
            for (const observer of MockIntersectionObserver.instances) observer.emit(true);
        });

        expect(container.querySelector('[data-slot="member-card-background-static"]')).toBeNull();
        expect(container.querySelector('[data-slot="user-status-background-scrim"]')).toBeNull();
        const copyButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
            (btn) => btn.textContent?.includes("@alice:example.org"),
        )!;
        const settingsButton = container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
        expect(copyButton.className).toContain("text-muted-foreground");
        expect(settingsButton.className).toContain("text-muted-foreground");
        expect(settingsButton.className).not.toContain("user-status-action-backdrop");
    });

    it("does not mount MemberCardBackgroundLayer or legibility scrim when member card backgrounds are disabled", async () => {
        prefState.value = false;
        await act(async () => {
            root.render(
                createElement(
                    TooltipProvider,
                    null,
                    createElement(LeftPanelFooter, { onSettingsClick: vi.fn() }),
                ),
            );
        });

        expect(container.querySelector('[data-slot="member-card-background"]')).toBeNull();
        expect(container.querySelector('[data-slot="user-status-background-scrim"]')).toBeNull();
        const settingsButton = container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
        expect(settingsButton.className).not.toContain("user-status-action-backdrop");
    });

    it("does not render legibility chrome while the member card backgrounds preference is still loading", async () => {
        prefState.isLoading = true;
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
                url: "mxc://example.org/card-bg-loading",
                animated: false,
            },
            member_card_background_state: "valid",
        });

        await act(async () => {
            root.render(
                createElement(
                    TooltipProvider,
                    null,
                    createElement(LeftPanelFooter, { onSettingsClick: vi.fn() }),
                ),
            );
        });

        expect(container.querySelector('[data-slot="member-card-background"]')).toBeNull();
        expect(container.querySelector('[data-slot="user-status-background-scrim"]')).toBeNull();
        const copyButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
            (btn) => btn.textContent?.includes("@alice:example.org"),
        )!;
        const settingsButton = container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
        expect(copyButton.className).toContain("text-muted-foreground");
        expect(settingsButton.className).toContain("text-muted-foreground");
        expect(settingsButton.className).not.toContain("user-status-action-backdrop");
    });

    it("preserves copy ID, settings click, and profile menu trigger interactions when a custom background is active", async () => {
        const onSettingsClick = vi.fn();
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
                url: "mxc://example.org/card-bg-3",
                animated: false,
            },
            member_card_background_state: "valid",
        });

        await act(async () => {
            root.render(
                createElement(
                    TooltipProvider,
                    null,
                    createElement(LeftPanelFooter, { onSettingsClick }),
                ),
            );
        });

        await act(async () => {
            for (const observer of MockIntersectionObserver.instances) observer.emit(true);
        });

        const userRow = container.querySelector<HTMLElement>("[data-username-hover]")!;
        expect(userRow.querySelector('[data-slot="user-status-background-scrim"]')).not.toBeNull();

        const copyButton = Array.from(userRow.querySelectorAll<HTMLButtonElement>("button")).find(
            (btn) => btn.textContent?.includes("@alice:example.org"),
        )!;
        const copyClasses = copyButton.className.split(/\s+/);
        expect(copyClasses).toContain("hover:bg-transparent");
        expect(copyClasses).toContain("hover:text-current");
        expect(copyClasses).not.toContain("hover:bg-accent");
        expect(copyClasses).not.toContain("hover:text-accent-foreground");
        await act(async () => {
            copyButton.click();
        });
        expect(clipboardMocks.writeClipboardText).toHaveBeenCalledWith("@alice:example.org");
        expect(copyButton.textContent).toContain("Copied");

        const settingsButton = userRow.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!;
        await act(async () => {
            settingsButton.click();
        });
        expect(onSettingsClick).toHaveBeenCalledTimes(1);

        const avatarTrigger = userRow.querySelector<HTMLButtonElement>("[data-left-panel-avatar-trigger]")!;
        expect(avatarTrigger).not.toBeNull();
        expect(avatarTrigger.getAttribute("aria-expanded")).toBe("false");
        await act(async () => {
            avatarTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
            avatarTrigger.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
        });
        expect(avatarTrigger.getAttribute("aria-expanded")).toBe("true");
    });

    it("keeps the card background and scrim inside the user section below the active voice panel divider", async () => {
        useVoiceStore.setState({
            joinState: {
                status: "loading",
                clientId: "client-1",
                roomId: "!voice:example.org",
                manualMuted: false,
                isDeafened: false,
            } as never,
        });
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
                url: "mxc://example.org/card-bg-2",
                animated: false,
            },
            member_card_background_state: "valid",
        });

        await act(async () => {
            root.render(
                createElement(
                    TooltipProvider,
                    null,
                    createElement(LeftPanelFooter, { onSettingsClick: vi.fn() }),
                ),
            );
        });

        await act(async () => {
            for (const observer of MockIntersectionObserver.instances) observer.emit(true);
        });

        const voiceSlot = container.querySelector<HTMLElement>("[data-voice-panel-slot]")!;
        const userRow = container.querySelector<HTMLElement>("[data-username-hover]")!;
        expect(voiceSlot).not.toBeNull();
        expect(voiceSlot.querySelector('[data-slot="member-card-background"]')).toBeNull();
        expect(voiceSlot.querySelector('[data-slot="user-status-background-scrim"]')).toBeNull();
        expect(userRow.className).toContain("border-t");
        expect(userRow.className).toContain("border-border");
        expect(userRow.querySelector('[data-slot="member-card-background-static"]')).not.toBeNull();
        expect(userRow.querySelector('[data-slot="user-status-background-scrim"]')).not.toBeNull();
    });
});
