// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNavigationStore } from "@/features/navigation";
import { ActiveMainContent } from "./active-main-content";

vi.mock("@/features/inbox", () => ({
    Inbox: () => <div data-testid="inbox-view">Inbox</div>,
}));
vi.mock("@/features/spaces", () => ({
    SpacePage: () => <div data-testid="space-view">Space</div>,
}));
vi.mock("@/features/timeline", () => ({
    ChatView: () => <div data-testid="chat-view">Chat</div>,
}));
vi.mock("@/features/voice", () => ({
    VoiceRoomView: () => <div data-testid="voice-view">Voice</div>,
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    useNavigationStore.setState({ destination: { kind: "inbox" } });
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

async function renderContent(overrides: Partial<Parameters<typeof ActiveMainContent>[0]> = {}) {
    await act(async () => {
        root.render(
            <ActiveMainContent
                activeRoomId={null}
                activeSpaceId={null}
                activeMetaSpace={null}
                shouldShowVoiceRoom={false}
                presentationGeneration={0}
                onOpenRoomSettings={vi.fn()}
                onOpenVoiceSettings={vi.fn()}
                onAddToSpaceClick={vi.fn()}
                onOpenSpaceSettings={vi.fn()}
                onJoinClick={vi.fn()}
                {...overrides}
            />,
        );
    });
}

describe("ActiveMainContent", () => {
    it.each([
        { kind: "inbox" as const },
        { kind: "messages" as const },
    ])("renders Inbox for $kind when no room, space, or Other rooms meta-space is active", async (destination) => {
        useNavigationStore.setState({ destination });
        await renderContent();

        expect(container.querySelector('[data-testid="inbox-view"]')).not.toBeNull();
    });

    it("renders OtherRoomsEmptyState instead of Inbox when Other rooms is active with no room selected", async () => {
        useNavigationStore.setState({ destination: { kind: "otherRooms" } });
        await renderContent({ activeMetaSpace: "otherRooms" });

        expect(container.querySelector('[data-testid="inbox-view"]')).toBeNull();
    });
});
