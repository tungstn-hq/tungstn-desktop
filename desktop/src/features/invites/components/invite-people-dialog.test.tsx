// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
  inviteUser: vi.fn(async () => undefined),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => bridgeMocks);
vi.mock("sonner", () => ({
  toast: toastMocks,
}));

import { InvitePeopleDialog } from "./invite-people-dialog";

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const baseProps = {
  open: true,
  clientId: "client-1",
  roomId: "!room:example.com",
  targetLabel: "Test Room",
  variant: "room" as const,
};

describe("InvitePeopleDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    bridgeMocks.inviteUser.mockReset().mockResolvedValue(undefined);
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("disables submit until a valid Matrix ID is entered", () => {
    act(() => {
      root.render(
        createElement(InvitePeopleDialog, { ...baseProps, onOpenChange: vi.fn() }),
      );
    });

    const submit = Array.from(document.querySelectorAll("button")).find((b) =>
      (b.textContent ?? "").includes("Send invite"),
    );
    expect(submit).toBeDefined();
    expect(submit!.disabled).toBe(true);

    const input = document.querySelector<HTMLInputElement>("#invite-user-id");
    expect(input).not.toBeNull();

    act(() => {
      setInputValue(input!, "not-a-matrix-id");
    });
    expect(submit!.disabled).toBe(true);

    act(() => {
      setInputValue(input!, "@alice:matrix.org");
    });
    expect(submit!.disabled).toBe(false);
  });

  it("calls bridge.inviteUser and closes on success (single-ID backward compatibility)", async () => {
    const onOpenChange = vi.fn();
    const onInvited = vi.fn();
    act(() => {
      root.render(createElement(InvitePeopleDialog, { ...baseProps, onOpenChange, onInvited }));
    });

    const input = document.querySelector<HTMLInputElement>("#invite-user-id")!;
    act(() => {
      setInputValue(input, "@Bob:matrix.org");
    });

    const form = document.querySelector<HTMLFormElement>("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Preserves exact MXID casing (never lowercases).
    expect(bridgeMocks.inviteUser).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "@Bob:matrix.org",
    );
    expect(onInvited).toHaveBeenCalledWith(["@Bob:matrix.org"]);
    expect(toastMocks.success).toHaveBeenCalledWith("Invited @Bob:matrix.org");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("surfaces an error if the bridge call fails", async () => {
    bridgeMocks.inviteUser.mockRejectedValueOnce(new Error("not allowed"));
    const onOpenChange = vi.fn();
    act(() => {
      root.render(createElement(InvitePeopleDialog, { ...baseProps, onOpenChange }));
    });

    const input = document.querySelector<HTMLInputElement>("#invite-user-id")!;
    act(() => {
      setInputValue(input, "@carol:matrix.org");
    });

    const form = document.querySelector<HTMLFormElement>("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onOpenChange).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("not allowed");
  });

  it("supports multi-chip paste, deduplication, pre-validation, Backspace removal, and sequential invites", async () => {
    let activeCalls = 0;
    let maxConcurrency = 0;
    bridgeMocks.inviteUser.mockImplementation(async () => {
      activeCalls += 1;
      maxConcurrency = Math.max(maxConcurrency, activeCalls);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeCalls -= 1;
    });

    const onOpenChange = vi.fn();
    const onInvited = vi.fn();
    act(() => {
      root.render(
        createElement(InvitePeopleDialog, {
          ...baseProps,
          onOpenChange,
          onInvited,
          existingMemberIds: new Set(["@existing:matrix.org"]),
          bannedUserIds: new Set(["@banned:matrix.org"]),
        }),
      );
    });

    const input = document.querySelector<HTMLInputElement>("#invite-user-id")!;
    // Paste multiple IDs with mixed delimiters, duplicates, invalid, existing, and banned entries.
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        getData: () => "@Alice:matrix.org, @Alice:matrix.org; @existing:matrix.org\n@banned:matrix.org bad-id @dave:matrix.org",
      },
    });
    act(() => {
      input.dispatchEvent(pasteEvent);
    });

    const chips = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="invite-chip"]'));
    expect(chips.map((c) => c.getAttribute("data-status"))).toEqual([
      "valid",
      "existing",
      "banned",
      "invalid",
      "valid",
    ]);
    expect(document.body.textContent).toContain("Banned — unban first");
    expect(document.body.textContent).toContain("Already in room");

    // Malformed chip blocks submission until removed.
    const submitBtn = Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.type === "submit",
    )!;
    expect(submitBtn.disabled).toBe(true);

    // Backspace on empty input removes last chip (@dave:matrix.org); re-add via Enter.
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    });
    expect(document.querySelectorAll('[data-slot="invite-chip"]').length).toBe(4);

    // Remove the invalid chip via its X button.
    const removeBadBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Remove bad-id"]')!;
    act(() => {
      removeBadBtn.click();
    });

    // Re-add @dave:matrix.org using Enter key.
    act(() => {
      setInputValue(input, "@dave:matrix.org");
    });
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent).toContain("Send 2 invites");

    const form = document.querySelector<HTMLFormElement>("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    expect(maxConcurrency).toBe(1);
    expect(bridgeMocks.inviteUser.mock.calls).toEqual([
      ["client-1", "!room:example.com", "@Alice:matrix.org"],
      ["client-1", "!room:example.com", "@dave:matrix.org"],
    ]);
    expect(onInvited).toHaveBeenCalledWith(["@Alice:matrix.org", "@dave:matrix.org"]);
    expect(toastMocks.success).toHaveBeenCalledWith("Invited 2 people");
  });

  it("keeps only failed chips with per-ID error messages on partial failure", async () => {
    bridgeMocks.inviteUser
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("M_LIMIT_EXCEEDED: Too many requests"));

    const onOpenChange = vi.fn();
    const onInvited = vi.fn();
    act(() => {
      root.render(createElement(InvitePeopleDialog, { ...baseProps, onOpenChange, onInvited }));
    });

    const input = document.querySelector<HTMLInputElement>("#invite-user-id")!;
    act(() => {
      setInputValue(input, "@ok:matrix.org, @throttled:matrix.org");
    });

    const form = document.querySelector<HTMLFormElement>("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => {
      const remainingChips = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="invite-chip"]'));
      expect(remainingChips.length).toBe(1);
      expect(remainingChips[0]?.textContent).toContain("@throttled:matrix.org");
      expect(remainingChips[0]?.textContent).toContain("M_LIMIT_EXCEEDED");
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onInvited).toHaveBeenCalledWith(["@ok:matrix.org"]);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Invited 1 of 2 people");
  });

  it("shows accurate Matrix Space invite scope copy when variant is space", () => {
    act(() => {
      root.render(
        createElement(InvitePeopleDialog, {
          ...baseProps,
          variant: "space",
          targetLabel: "Engineering",
          onOpenChange: vi.fn(),
        }),
      );
    });

    expect(document.body.textContent).toContain("access rooms open to space members");
    expect(document.body.textContent).toContain("Invite-only rooms still require separate invites");
  });

  it("stops sending remaining sequential invites when unmounted mid-batch", async () => {
    let resolveFirst!: (value: undefined) => void;
    const firstInvite = new Promise<undefined>((resolve) => {
      resolveFirst = resolve;
    });
    bridgeMocks.inviteUser
      .mockReturnValueOnce(firstInvite)
      .mockResolvedValue(undefined);

    const onOpenChange = vi.fn();
    const onInvited = vi.fn();
    act(() => {
      root.render(createElement(InvitePeopleDialog, { ...baseProps, onOpenChange, onInvited }));
    });

    const input = document.querySelector<HTMLInputElement>("#invite-user-id")!;
    act(() => {
      setInputValue(input, "@one:matrix.org, @two:matrix.org, @three:matrix.org");
    });

    const form = document.querySelector<HTMLFormElement>("form")!;
    act(() => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => {
      expect(bridgeMocks.inviteUser).toHaveBeenCalledTimes(1);
    });

    // Unmount while the first invite is still in flight.
    act(() => {
      root.unmount();
    });
    await act(async () => {
      resolveFirst(undefined);
      await Promise.resolve();
    });

    expect(bridgeMocks.inviteUser).toHaveBeenCalledTimes(1);
    expect(onInvited).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(toastMocks.success).not.toHaveBeenCalled();

    // Recreate root for afterEach cleanup.
    root = createRoot(container);
  });
});
