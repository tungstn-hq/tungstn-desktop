// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
  inviteUser: vi.fn(async () => undefined),
}));

vi.mock("@/core/bridge/rooms", () => bridgeMocks);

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
    bridgeMocks.inviteUser.mockClear();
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

  it("calls bridge.inviteUser and closes on success", async () => {
    const onOpenChange = vi.fn();
    act(() => {
      root.render(createElement(InvitePeopleDialog, { ...baseProps, onOpenChange }));
    });

    const input = document.querySelector<HTMLInputElement>("#invite-user-id")!;
    act(() => {
      setInputValue(input, "@bob:matrix.org");
    });

    const form = document.querySelector<HTMLFormElement>("form")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(bridgeMocks.inviteUser).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "@bob:matrix.org",
    );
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
});
