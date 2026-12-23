// @vitest-environment happy-dom
import { createElement, Fragment } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import { RoomType, type RoomSummary } from "@/core/types";
import { ContextActionHost } from "@/features/context-actions";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import {
  cleanupComposerTestDom,
  Composer,
  type ComposerTestDom,
  mockAcceptInvite,
  mockJoinRoomByAddress,
  mockKnockRoomByAddress,
  mockPreviewRoomByAddress,
  roomAccessPreview,
  setupComposerTestDom,
  useJoinOperationStore,
} from "./composer-test-harness";

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.setSelectionRange(value.length, value.length);
  input.dispatchEvent(new InputEvent("input", {
    bubbles: true,
    inputType: "insertText",
    data: value,
  }));
}

function keydown(target: Element, key: string, options: { shiftKey?: boolean } = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    shiftKey: options.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

describe("Composer /join UX overhaul", () => {
  let container: HTMLDivElement;
  let root: ComposerTestDom["root"];
  let testDom: ComposerTestDom;
  let onOpenJoinByAddress: ReturnType<typeof vi.fn<(address: string) => void>>;

  beforeEach(() => {
    testDom = setupComposerTestDom();
    container = testDom.container;
    root = testDom.root;
    onOpenJoinByAddress = vi.fn();
    useRoomStore.setState({ rooms: [], activeRoomId: "!current:example.org" });
    useSpaceStore.setState({ spaces: [], roomFilters: [], activeSpaceId: null, activeMetaSpace: null });
  });

  afterEach(async () => {
    await cleanupComposerTestDom(testDom);
    vi.useRealTimers();
  });

  async function renderComposer(clientId = "@me:example.org", roomId = "!current:example.org") {
    await act(async () => {
      root.render(
        createElement(
          Fragment,
          null,
          createElement(ContextActionHost, { onOpenJoinByAddress }),
          createElement(Composer, {
            roomId,
            clientId,
            effectiveEmojiEntries: [],
            emoticonMap: new Map(),
            customGifResults: [],
            replyingTo: null,
            onClearReply: vi.fn(),
            onScrollToBottom: vi.fn(),
          }),
        ),
      );
    });
  }

  async function enterJoinMode(address = "") {
    await act(async () => {
      const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
      editor.textContent = `/join ${address}`;
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  const addressInput = () =>
    container.querySelector<HTMLInputElement>('[data-slash-command-param-input="roomAddress"]');
  const addressChip = () =>
    container.querySelector<HTMLElement>('[data-slash-command-param="roomAddress"]');
  const inlineHint = () =>
    container.querySelector<HTMLElement>('[data-slash-command-param-hint="roomAddress"]');
  const joinActionButton = () =>
    container.querySelector<HTMLButtonElement>('[data-composer-join-action="true"]');
  const previewStrip = () =>
    container.querySelector<HTMLElement>("[data-composer-join-preview-strip]");

  it("hides attachment, GIF, and Emoji pickers in /join and /leave command chrome while keeping them for /me", async () => {
    await renderComposer();

    expect(container.querySelector('[aria-label="Upload file or image"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Emoji picker"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="GIF picker"]')).not.toBeNull();

    await enterJoinMode("");
    expect(container.querySelector('[aria-label="Upload file or image"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Emoji picker"]')).toBeNull();
    expect(container.querySelector('button[aria-label="GIF picker"]')).toBeNull();
    expect(joinActionButton()?.textContent).toBe("Join");
    expect(joinActionButton()?.disabled).toBe(true);

    // Exit /join and enter /leave — attachment/GIF/Emoji pickers also hidden
    await act(async () => {
      keydown(addressInput()!, "Escape");
    });
    await act(async () => {
      const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
      editor.textContent = "/leave";
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector('[aria-label="Upload file or image"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Emoji picker"]')).toBeNull();
    expect(container.querySelector('button[aria-label="GIF picker"]')).toBeNull();

    // Exit /leave and enter /me — normal message pickers return
    await act(async () => {
      keydown(container.querySelector<HTMLInputElement>('input[data-composer-slash-command-name="leave"]')!, "Escape");
    });
    await act(async () => {
      const editor = container.querySelector<HTMLElement>('[data-testid="mock-editor"]')!;
      editor.textContent = "/me waves";
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelector('[aria-label="Upload file or image"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="Emoji picker"]')).not.toBeNull();
  });

  it("renders calm inline hints for idle, incomplete, Tab own-homeserver completion, and syntax errors", async () => {
    vi.useFakeTimers();
    await renderComposer("@me:matrix.org");

    // Idle state: neutral chip, inline hint, disabled Join pill, 0 preview strips
    await enterJoinMode("");
    expect(addressChip()?.dataset.slashCommandParamTone).toBe("neutral");
    expect(inlineHint()?.textContent).toBe("Alias, room ID, or Matrix link");
    expect(joinActionButton()?.disabled).toBe(true);
    expect(previewStrip()).toBeNull();

    // Incomplete alias prefix: neutral chip (no red!), Tab hint for own homeserver
    await act(async () => {
      setInputValue(addressInput()!, "#japanese_anime");
    });
    expect(addressChip()?.dataset.slashCommandParamValidation).toBe("incomplete");
    expect(addressChip()?.dataset.slashCommandParamTone).toBe("neutral");
    expect(inlineHint()?.textContent).toBe("Tab for :matrix.org");
    expect(joinActionButton()?.disabled).toBe(true);
    expect(mockPreviewRoomByAddress).not.toHaveBeenCalled();

    // Tab appends :matrix.org in one keystroke and triggers preview immediately (0ms delay)!
    await act(async () => {
      keydown(addressInput()!, "Tab");
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    });
    expect(addressInput()?.value).toBe("#japanese_anime:matrix.org");
    expect(mockPreviewRoomByAddress).toHaveBeenCalledWith("#japanese_anime:matrix.org", "@me:matrix.org");

    // Syntax error on user ID: destructive chip + user-ID-specific diagnostic + disabled Join pill
    await act(async () => {
      setInputValue(addressInput()!, "@alice:matrix.org");
    });
    expect(addressChip()?.dataset.slashCommandParamValidation).toBe("invalid");
    expect(addressChip()?.dataset.slashCommandParamTone).toBe("destructive");
    expect(inlineHint()?.textContent).toContain("user ID");
    expect(joinActionButton()?.disabled).toBe(true);
  });

  it("shows inline loading spinner and slow hint at 2.5s while keeping Enter/Join enabled", async () => {
    vi.useFakeTimers();
    mockPreviewRoomByAddress.mockImplementation(() => new Promise(() => undefined));
    await renderComposer("@me:matrix.org");
    await enterJoinMode("#slow:federation.org");

    expect(previewStrip()).toBeNull();
    expect(addressChip()?.dataset.slashCommandParamTone).toBe("loading");
    expect(container.querySelector('[data-slash-command-param-spinner="roomAddress"]')).not.toBeNull();
    expect(inlineHint()?.textContent).toBe("Checking federation.org…");
    expect(joinActionButton()?.disabled).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(inlineHint()?.textContent).toBe("Still checking federation.org… · Enter to join");
    expect(joinActionButton()?.disabled).toBe(false);

    // Pressing Enter while loading starts join directly without blocking
    await act(async () => {
      keydown(addressInput()!, "Enter");
      await Promise.resolve();
    });
    expect(mockJoinRoomByAddress).toHaveBeenCalledWith(
      "#slow:federation.org",
      "@me:matrix.org",
      expect.any(String),
    );
  });

  it("performs instant 0ms local lookup for already-joined rooms and navigates locally with zero network calls", async () => {
    vi.useFakeTimers();
    const localRoom = {
      client_id: "@me:matrix.org",
      room_id: "!local:matrix.org",
      display_name: "Local Hangout",
      avatar_url: null,
      topic: "Already here",
      permalink: "https://matrix.to/#/#local:matrix.org",
      room_type: RoomType.Default,
      membership: "Joined",
      is_direct: false,
      member_count: 9,
    } as RoomSummary;
    useRoomStore.setState({ rooms: [localRoom], activeRoomId: "!current:matrix.org" });
    mockPreviewRoomByAddress.mockImplementation(() => new Promise(() => undefined));

    await renderComposer("@me:matrix.org", "!current:matrix.org");
    await enterJoinMode("#local:matrix.org");

    // 0ms — before advancing any timers!
    expect(previewStrip()?.dataset.composerJoinPreviewKind).toBe("already-joined");
    expect(container.querySelector("[data-composer-join-preview-name]")?.textContent).toBe("Local Hangout");
    expect(joinActionButton()?.textContent).toBe("Open");
    expect(joinActionButton()?.disabled).toBe(false);

    await act(async () => {
      joinActionButton()!.click();
      await Promise.resolve();
    });
    expect(mockJoinRoomByAddress).not.toHaveBeenCalled();
    expect(useRoomStore.getState().activeRoomId).toBe("!local:matrix.org");

    // Viewing that exact room disables Open with label "Here"
    await renderComposer("@me:matrix.org", "!local:matrix.org");
    await enterJoinMode("#local:matrix.org");
    expect(joinActionButton()?.textContent).toBe("Here");
    expect(joinActionButton()?.disabled).toBe(true);
  });

  it("renders Space, Voice, Invited, Knockable, Knock Pending, Blocked, Banned, and Limited preview states", async () => {
    vi.useFakeTimers();
    await renderComposer("@me:matrix.org");

    // 1. Space preview (square avatar + Space kind + Joinable)
    mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
      client_id: "@me:matrix.org",
      room_id: "!space:matrix.org",
      address: "#space:matrix.org",
      display_name: "Tungstn HQ",
      room_type: RoomType.Space,
      member_count: 120,
      topic: "Community space",
    }));
    await enterJoinMode("#space:matrix.org");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.textContent).toContain("Tungstn HQ");
    expect(previewStrip()?.textContent).toContain("Space");
    expect(previewStrip()?.textContent).toContain("120 members");
    expect(previewStrip()?.querySelector('[data-slot="avatar"]')?.getAttribute("data-shape")).toBe("square");
    expect(joinActionButton()?.textContent).toBe("Join");

    // 2. Invited room -> Accept pill calls acceptInvite
    mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
      client_id: "@me:matrix.org",
      room_id: "!invited:matrix.org",
      address: "#invited:matrix.org",
      display_name: "Secret Room",
      membership: "Invited",
    }));
    await act(async () => { setInputValue(addressInput()!, "#invited:matrix.org"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.dataset.composerJoinPreviewKind).toBe("invited");
    expect(joinActionButton()?.textContent).toBe("Accept");
    await act(async () => { joinActionButton()!.click(); await Promise.resolve(); });
    expect(mockAcceptInvite).toHaveBeenCalledWith("@me:matrix.org", "!invited:matrix.org");

    // 3. Knockable room -> Approval required + Add note… + Shift+Enter handoff + Enter knock
    mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
      client_id: "@me:matrix.org",
      room_id: "!knock:matrix.org",
      address: "#knock:matrix.org",
      display_name: "Private Guild",
      join_rule: "Knock",
      room_type: RoomType.VoipRoom,
    }));
    await enterJoinMode("#knock:matrix.org");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.dataset.composerJoinPreviewKind).toBe("knockable");
    expect(previewStrip()?.textContent).toContain("Voice");
    expect(joinActionButton()?.textContent).toBe("Request");

    // Shift+Enter opens prefilled AddRoomDialog
    await act(async () => { keydown(addressInput()!, "Enter", { shiftKey: true }); });
    expect(onOpenJoinByAddress).toHaveBeenCalledWith("#knock:matrix.org");

    // Clicking "Add note…" opens prefilled AddRoomDialog
    onOpenJoinByAddress.mockClear();
    const addNoteButton = Array.from(previewStrip()!.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Add note"));
    await act(async () => { addNoteButton?.click(); });
    expect(onOpenJoinByAddress).toHaveBeenCalledWith("#knock:matrix.org");

    // Pressing Enter submits knock without reason
    await act(async () => { keydown(addressInput()!, "Enter"); await Promise.resolve(); });
    expect(mockKnockRoomByAddress).toHaveBeenCalledWith("#knock:matrix.org", "@me:matrix.org", null);

    // 4. Knock Pending -> Pending disabled + Manage… opens prefilled dialog
    mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
      client_id: "@me:matrix.org",
      room_id: "!pending:matrix.org",
      address: "#pending:matrix.org",
      display_name: "Pending Guild",
      membership: "Knocked",
      join_rule: "Knock",
    }));
    await enterJoinMode("#pending:matrix.org");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.dataset.composerJoinPreviewKind).toBe("knock-pending");
    expect(joinActionButton()?.textContent).toBe("Pending");
    expect(joinActionButton()?.disabled).toBe(true);
    const manageButton = Array.from(previewStrip()!.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Manage"));
    onOpenJoinByAddress.mockClear();
    await act(async () => { manageButton?.click(); });
    expect(onOpenJoinByAddress).toHaveBeenCalledWith("#pending:matrix.org");

    // 5. Blocked (Invite only, Restricted, Banned) -> disabled Join pill, never fires join
    for (const blockedCase of [
      { address: "#invite:matrix.org", overrides: { join_rule: "Invite" as const }, badge: "Invite only" },
      { address: "#restricted:matrix.org", overrides: { join_rule: "Restricted" as const, can_join_restricted: false }, badge: "Space members only" },
      { address: "#banned:matrix.org", overrides: { membership: "Banned" as const }, badge: "Banned" },
    ]) {
      mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
        client_id: "@me:matrix.org",
        address: blockedCase.address,
        ...blockedCase.overrides,
      }));
      await act(async () => { setInputValue(addressInput()!, blockedCase.address); });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(previewStrip()?.textContent).toContain(blockedCase.badge);
      expect(joinActionButton()?.disabled).toBe(true);
      await act(async () => { keydown(addressInput()!, "Enter"); await Promise.resolve(); });
      expect(mockJoinRoomByAddress).not.toHaveBeenCalled();
    }

    // 6. Limited preview (!roomId with Unknown rule, 0 members, no name) -> Join enabled
    mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
      client_id: "@me:matrix.org",
      room_id: "!opaque:matrix.org",
      address: "!opaque:matrix.org",
      display_name: null,
      member_count: 0,
      membership: "Unknown",
      join_rule: "Unknown",
      join_rule_raw: null,
    }));
    await act(async () => { setInputValue(addressInput()!, "!opaque:matrix.org"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.dataset.composerJoinPreviewKind).toBe("limited");
    expect(previewStrip()?.textContent).toContain("Details unavailable");
    expect(previewStrip()?.textContent).toContain("Preview unavailable — you can still try joining");
    expect(joinActionButton()?.disabled).toBe(false);
  });

  it("handles 404, 429, and Timeout preview errors with Retry and Join Anyway, plus 3-stage Esc dismissal", async () => {
    vi.useFakeTimers();
    await renderComposer("@me:matrix.org");

    // 404 -> destructive strip, Retry only (no Join Anyway), Join pill disabled
    mockPreviewRoomByAddress.mockRejectedValueOnce(new CoreCommandError({
      kind: "MatrixApi",
      code: null,
      matrixErrorCode: "M_NOT_FOUND",
      httpStatusCode: 404,
      message: "Not found",
    }));
    await enterJoinMode("#missing:example.org");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.dataset.composerJoinPreviewStrip).toBe("error");
    expect(previewStrip()?.textContent).toContain("No room or space found on example.org.");
    expect(previewStrip()?.textContent).not.toContain("Join Anyway");
    expect(joinActionButton()?.disabled).toBe(true);

    // 429 -> warning strip with seconds
    mockPreviewRoomByAddress.mockRejectedValueOnce(new CoreCommandError({
      kind: "MatrixApi",
      code: null,
      matrixErrorCode: "M_LIMIT_EXCEEDED",
      httpStatusCode: 429,
      retryAfterMs: 5000,
      message: "Rate limited",
    }));
    await act(async () => { setInputValue(addressInput()!, "#busy:example.org"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.textContent).toContain("Rate-limited. Try again in 5s.");

    // Timeout -> warning strip with Retry and Join Anyway, Join pill stays enabled
    mockPreviewRoomByAddress.mockRejectedValueOnce(new CoreCommandError({
      kind: "Timeout",
      code: null,
      matrixErrorCode: null,
      httpStatusCode: null,
      message: "Timed out",
    }));
    await act(async () => { setInputValue(addressInput()!, "#flaky:example.org"); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.textContent).toContain("Couldn't reach example.org to preview.");
    expect(joinActionButton()?.disabled).toBe(false);

    // Clicking Retry triggers an immediate fresh lookup (0ms delay)
    mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
      client_id: "@me:matrix.org",
      address: "#flaky:example.org",
      display_name: "Recovered Room",
    }));
    const retryBtn = Array.from(previewStrip()!.querySelectorAll("button"))
      .find((b) => b.textContent === "Retry");
    await act(async () => {
      retryBtn?.click();
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    });
    expect(previewStrip()?.dataset.composerJoinPreviewStrip).toBe("valid");
    expect(previewStrip()?.textContent).toContain("Recovered Room");

    // 3-stage Esc dismissal:
    // 1st Esc dismisses strip, keeping address in chip + inline display-name hint
    await act(async () => { keydown(addressInput()!, "Escape"); });
    expect(previewStrip()).toBeNull();
    expect(addressInput()?.value).toBe("#flaky:example.org");
    expect(inlineHint()?.textContent).toBe("Recovered Room");

    // 2nd Esc clears chip value
    await act(async () => { keydown(addressInput()!, "Escape"); });
    expect(addressInput()?.value).toBe("");

    // 3rd Esc exits /join back to normal composer
    await act(async () => { keydown(addressInput()!, "Escape"); });
    expect(container.querySelector('[data-slash-command-input-root="join"]')).toBeNull();
    expect(container.querySelector('[data-testid="mock-editor"]')).not.toBeNull();

    // Clicking Join Anyway on a timeout error starts non-blocking join and clears composer
    mockPreviewRoomByAddress.mockRejectedValueOnce(new CoreCommandError({
      kind: "Timeout",
      code: null,
      matrixErrorCode: null,
      httpStatusCode: null,
      message: "Timed out",
    }));
    await enterJoinMode("#force:example.org");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const joinAnywayBtn = Array.from(previewStrip()!.querySelectorAll("button"))
      .find((b) => b.textContent === "Join Anyway");
    expect(joinAnywayBtn).not.toBeNull();
    await act(async () => {
      joinAnywayBtn?.click();
      await Promise.resolve();
    });
    expect(mockJoinRoomByAddress).toHaveBeenCalledWith(
      "#force:example.org",
      "@me:matrix.org",
      expect.any(String),
    );
    expect(useJoinOperationStore.getState().jobs).toHaveLength(1);
    expect(container.querySelector('[data-slash-command-input-root="join"]')).toBeNull();
  });

  it("re-shows the preview strip after 3-stage Esc and re-entering the same address, and does not trap Tab or submit knock on Tab", async () => {
    vi.useFakeTimers();
    await renderComposer("@me:matrix.org");

    mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
      client_id: "@me:matrix.org",
      room_id: "!knock:matrix.org",
      address: "#knock:matrix.org",
      display_name: "Private Guild",
      join_rule: "Knock",
    }));
    await enterJoinMode("#knock:matrix.org");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.dataset.composerJoinPreviewKind).toBe("knockable");

    // Tab on a complete knockable address must NOT preventDefault or submit knock
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => { addressInput()!.dispatchEvent(tabEvent); });
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(mockKnockRoomByAddress).not.toHaveBeenCalled();

    // 3-stage Esc out, then re-enter the exact same address -> strip must reappear
    await act(async () => { keydown(addressInput()!, "Escape"); });
    expect(previewStrip()).toBeNull();
    await act(async () => { keydown(addressInput()!, "Escape"); });
    await act(async () => { keydown(addressInput()!, "Escape"); });

    mockPreviewRoomByAddress.mockResolvedValueOnce(roomAccessPreview({
      client_id: "@me:matrix.org",
      room_id: "!knock:matrix.org",
      address: "#knock:matrix.org",
      display_name: "Private Guild",
      join_rule: "Knock",
    }));
    await enterJoinMode("#knock:matrix.org");
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewStrip()?.dataset.composerJoinPreviewStrip).toBe("valid");
    expect(previewStrip()?.textContent).toContain("Private Guild");
  });
});
