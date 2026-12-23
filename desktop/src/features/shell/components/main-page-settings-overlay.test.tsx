// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deferredOverlayModule = vi.hoisted(() => {
  let resolve: (() => void) | null = null;
  let promise = new Promise<void>((res) => {
    resolve = res;
  });
  return {
    reset() {
      promise = new Promise<void>((res) => {
        resolve = res;
      });
    },
    wait: () => promise,
    resolve: () => resolve?.(),
  };
});

vi.mock("./restart-update-button", () => ({ RestartUpdateButton: () => null }));
vi.mock("@/features/navigation", () => ({
  EventNavigationHost: () => null,
  NavigationHistoryControls: () => <div data-testid="nav-history" />,
  RoomJoinHost: () => null,
  useNavigationRestoration: () => undefined,
}));
vi.mock("@/hooks/use-core-events", () => ({ useCoreEvents: () => undefined }));
vi.mock("@/core/events/notification-audio-service", () => ({ useNotificationAudioService: () => undefined }));
vi.mock("@/core/events/notification-main-sync", () => ({
  useAppBadgeCountSync: () => undefined,
  useNotificationClickActions: () => true,
  useNotificationMainContextSync: () => undefined,
  useNotificationMainPolicySync: () => undefined,
}));
vi.mock("@/core/commands/use-command", () => ({ useCommandHandler: () => () => undefined }));
vi.mock("@/features/room-list", () => ({ AddRoomDialog: () => null }));
vi.mock("@/features/context-actions", () => ({ ContextActionHost: () => null }));
vi.mock("@/features/verification", () => ({
  openSecuritySetup: vi.fn(),
  SecuritySetupHost: () => null,
  VerificationBanner: () => null,
  VerificationHost: () => null,
}));
vi.mock("@/features/direct-messages", () => ({ NewChatDialog: () => null }));
vi.mock("@/features/user-info-popover", () => ({
  UserInfoPopoverProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("./main-page/active-content-coordinator", () => ({
  ActiveContentCoordinator: () => <div data-testid="workspace-content">Workspace</div>,
}));
vi.mock("./main-page/global-navigation", () => ({
  GlobalNavigation: () => <div data-testid="global-navigation">Global Nav</div>,
}));
vi.mock("./main-page/navigation-surface", () => ({
  NavigationSurface: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("./main-page/offline-banner", () => ({
  OfflineBanner: () => null,
  useOnlineStatus: () => true,
}));
vi.mock("./shortcut-overview", () => ({ ShortcutOverview: () => null }));
vi.mock("./command-palette", () => ({ CommandPalette: () => null }));

describe("MainPage initial settings overlay transition", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.resetModules();
    deferredOverlayModule.reset();
    vi.doMock("./main-page/settings-overlays", async () => {
      await deferredOverlayModule.wait();
      return {
        SettingsOverlays: () => <div data-testid="settings-overlay-loaded">Settings Loaded</div>,
      };
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.doUnmock("./main-page/settings-overlays");
  });

  it("keeps the regular workspace visible until the lazy settings overlay chunk resolves on first open", async () => {
    const { MainPage } = await import("./main-page");
    const { useShellStore } = await import("../state/shell-store");
    useShellStore.setState({
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });

    await act(async () => {
      root.render(<MainPage />);
    });

    const workspaceContent = container.querySelector<HTMLElement>('[data-testid="workspace-content"]');
    const workspaceWrapper = workspaceContent?.closest("div.transition-opacity") as HTMLElement | null;
    expect(workspaceWrapper).not.toBeNull();
    expect(workspaceWrapper?.className).not.toContain("opacity-0");
    expect(container.querySelector('[data-testid="global-navigation"]')).not.toBeNull();

    await act(async () => {
      useShellStore.getState().openSettings();
    });

    // While the settings chunk is still loading on first open, the regular screen must remain visible.
    expect(workspaceWrapper?.className).not.toContain("opacity-0");
    expect(workspaceWrapper?.getAttribute("aria-hidden")).toBeNull();
    expect(container.querySelector('[data-testid="global-navigation"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="settings-overlay-loaded"]')).toBeNull();

    await act(async () => {
      deferredOverlayModule.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Once loaded, the overlay mounts and the underlying workspace hides together.
    expect(container.querySelector('[data-testid="settings-overlay-loaded"]')).not.toBeNull();
    expect(workspaceWrapper?.className).toContain("opacity-0");
    expect(workspaceWrapper?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector('[data-testid="global-navigation"]')).toBeNull();
  });

  it("does not flash the settings overlay or hide navigation if closed before the initial lazy chunk resolves", async () => {
    const { MainPage } = await import("./main-page");
    const { useShellStore } = await import("../state/shell-store");
    useShellStore.setState({
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });

    await act(async () => {
      root.render(<MainPage />);
    });

    await act(async () => {
      useShellStore.getState().openSettings();
    });

    expect(container.querySelector('[data-testid="settings-overlay-loaded"]')).toBeNull();

    await act(async () => {
      useShellStore.getState().closeSettings();
    });

    await act(async () => {
      deferredOverlayModule.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="settings-overlay-loaded"]')).toBeNull();
    expect(container.querySelector('[data-testid="global-navigation"]')).not.toBeNull();
  });
});
