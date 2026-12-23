// @vitest-environment happy-dom
import { createElement } from "react";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageDeleteDialog } from "./message-delete-dialog";

vi.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({ children }: { children: ReactNode }) =>
    createElement("div", { "data-slot": "alert-dialog" }, children),
  AlertDialogContent: ({ children }: { children: ReactNode }) =>
    createElement("div", { "data-slot": "alert-dialog-content" }, children),
  AlertDialogHeader: ({ children }: { children: ReactNode }) =>
    createElement("div", { "data-slot": "alert-dialog-header" }, children),
  AlertDialogTitle: ({ children }: { children: ReactNode }) =>
    createElement("div", { "data-slot": "alert-dialog-title" }, children),
  AlertDialogDescription: ({ children }: { children: ReactNode }) =>
    createElement("div", { "data-slot": "alert-dialog-description" }, children),
  AlertDialogFooter: ({ children }: { children: ReactNode }) =>
    createElement("div", { "data-slot": "alert-dialog-footer" }, children),
  AlertDialogCancel: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", props, children),
  AlertDialogAction: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", props, children),
}));

describe("MessageDeleteDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders nothing until a message is selected", async () => {
    await act(async () => {
      root.render(createElement(MessageDeleteDialog, {
        request: null,
        onOpenChange: vi.fn(),
        onConfirm: vi.fn(),
      }));
    });

    expect(container.textContent).not.toContain("Delete message?");
  });

  it("cancels and confirms the selected message", async () => {
    const onOpenChange = vi.fn();
    const onConfirm = vi.fn();

    await act(async () => {
      root.render(createElement(MessageDeleteDialog, {
        request: {
          eventId: "$selected",
          senderName: "Alice",
          preview: "Message body",
        },
        onOpenChange,
        onConfirm,
      }));
    });

    expect(container.textContent).toContain("Delete message?");
    expect(container.textContent).toContain("Alice");
    expect(container.textContent).toContain("Message body");

    const buttons = Array.from(container.querySelectorAll("button"));
    await act(async () => {
      buttons.find((button) => button.textContent === "Cancel")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);

    await act(async () => {
      buttons.find((button) => button.textContent === "Delete")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onConfirm).toHaveBeenCalledWith("$selected");
  });

  it("switches selected message metadata", async () => {
    await act(async () => {
      root.render(createElement(MessageDeleteDialog, {
        request: {
          eventId: "$first",
          senderName: "Alice",
          preview: "First",
        },
        onOpenChange: vi.fn(),
        onConfirm: vi.fn(),
      }));
    });
    expect(container.textContent).toContain("First");

    await act(async () => {
      root.render(createElement(MessageDeleteDialog, {
        request: {
          eventId: "$second",
          senderName: "Bob",
          preview: "Second",
        },
        onOpenChange: vi.fn(),
        onConfirm: vi.fn(),
      }));
    });

    expect(container.textContent).not.toContain("First");
    expect(container.textContent).toContain("Bob");
    expect(container.textContent).toContain("Second");
  });

  it("renders the message preview as a truncating body sibling outside AlertDialogHeader", async () => {
    const longUrl = `https://example.invalid/${"a".repeat(200)}`;
    await act(async () => {
      root.render(createElement(MessageDeleteDialog, {
        request: {
          eventId: "$long",
          senderName: "VeryLongSenderNameWithoutSpacesForOverflowTesting",
          preview: longUrl,
        },
        onOpenChange: vi.fn(),
        onConfirm: vi.fn(),
      }));
    });

    const content = container.querySelector<HTMLElement>("[data-slot='alert-dialog-content']");
    const header = container.querySelector<HTMLElement>("[data-slot='alert-dialog-header']");
    const preview = container.querySelector<HTMLElement>("[data-slot='message-delete-preview']");
    const footer = container.querySelector<HTMLElement>("[data-slot='alert-dialog-footer']");

    expect(preview).not.toBeNull();
    expect(header?.contains(preview)).toBe(false);
    expect(preview?.parentElement).toBe(content);
    expect(Array.from(content?.children ?? [])).toEqual([header, preview, footer]);
    expect(preview?.className).toContain("w-full");
    expect(preview?.className).toContain("min-w-0");

    const lines = Array.from(preview?.children ?? []) as HTMLElement[];
    expect(lines).toHaveLength(2);
    expect(lines[0]?.className).toContain("truncate");
    expect(lines[1]?.className).toContain("truncate");
    expect(lines[1]?.textContent).toBe(longUrl);
  });
});
