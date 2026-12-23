// @vitest-environment happy-dom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceSummary } from "@/core/types";
import { AddRoomDialogFooter } from "./footer";

const baseProps: ComponentProps<typeof AddRoomDialogFooter> = {
  activeView: "create",
  activeSpace: null,
  isSubmitting: false,
  address: "#example:matrix.org",
  selectedExistingId: null,
  onClose: vi.fn(),
  onCreate: vi.fn(),
  onJoin: vi.fn(),
  onAddExisting: vi.fn(),
};

const sampleSpace = {
  space_id: "!space:matrix.org",
  client_id: "client-1",
  display_name: "Engineering",
  avatar_url: null,
  banner_url: null,
  topic: null,
  membership: "Joined",
  order: null,
  permalink: null,
  room_version: null,
  upgrade: null,
} as unknown as SpaceSummary;

describe("AddRoomDialogFooter action hierarchy", () => {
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

  it("uses a quiet Cancel beside the primary Create action", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialogFooter, baseProps));
    });

    const [cancel, createButton] = container.querySelectorAll("button");
    expect(cancel?.textContent).toBe("Cancel");
    expect(cancel?.classList.contains("border-border")).toBe(false);
    expect(cancel?.classList.contains("mr-auto")).toBe(false);
    expect(createButton?.textContent).toBe("Create");
    expect(createButton?.classList.contains("text-primary-foreground")).toBe(true);
    expect(createButton?.disabled).toBe(false);
  });

  it("disables Create only while submitting", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialogFooter, {
        ...baseProps,
        isSubmitting: true,
      }));
    });

    const [cancel, createButton] = container.querySelectorAll("button");
    expect(cancel?.disabled).toBe(true);
    expect(createButton?.disabled).toBe(true);
  });

  it("uses a quiet Cancel beside the primary Join action", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialogFooter, {
        ...baseProps,
        activeView: "join",
      }));
    });

    const [cancel, join] = container.querySelectorAll("button");
    expect(cancel?.textContent).toBe("Cancel");
    expect(cancel?.classList.contains("border-border")).toBe(false);
    expect(cancel?.classList.contains("mr-auto")).toBe(false);
    expect(join?.textContent).toBe("Check Access");
    expect(join?.classList.contains("text-primary-foreground")).toBe(true);
  });

  it("uses destructive-outline styling when cancelling a pending knock request", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialogFooter, {
        ...baseProps,
        activeView: "join",
        joinAccessMode: "pending",
      }));
    });

    const [, action] = container.querySelectorAll("button");
    expect(action?.textContent).toBe("Cancel Request");
    expect(action?.classList.contains("text-destructive")).toBe(true);
  });

  it("enables Add to Space only when an existing room is selected", async () => {
    await act(async () => {
      root.render(createElement(AddRoomDialogFooter, {
        ...baseProps,
        activeView: "existing",
        activeSpace: sampleSpace,
        selectedExistingId: null,
      }));
    });

    const [, addButton] = container.querySelectorAll("button");
    expect(addButton?.textContent).toBe("Add to Space");
    expect(addButton?.disabled).toBe(true);

    await act(async () => {
      root.render(createElement(AddRoomDialogFooter, {
        ...baseProps,
        activeView: "existing",
        activeSpace: sampleSpace,
        selectedExistingId: "!room:matrix.org",
      }));
    });

    const [, enabledButton] = container.querySelectorAll("button");
    expect(enabledButton?.disabled).toBe(false);
  });
});
