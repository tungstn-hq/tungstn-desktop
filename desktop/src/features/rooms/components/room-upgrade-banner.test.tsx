// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RoomUpgradeBanner } from "./room-upgrade-banner";

let root: Root;
let node: HTMLDivElement;

beforeEach(() => {
  node = document.createElement("div");
  document.body.appendChild(node);
  root = createRoot(node);
});

afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
});

it("shows a single message when the replacement cannot be opened", async () => {
  await act(async () => root.render(<RoomUpgradeBanner />));
  expect(node.querySelector('[role="status"]')?.textContent).toBe("This room has been replaced");
  expect(node.querySelector("button")).toBeNull();
});

it("offers an open action alongside the notice when the replacement is available", async () => {
  const open = vi.fn();
  await act(async () =>
    root.render(<RoomUpgradeBanner replacementAction={{ kind: "open", onAction: open }} />),
  );
  const button = node.querySelector("button")!;
  expect(button.textContent).toBe("Open replacement");
  await act(async () => button.click());
  expect(open).toHaveBeenCalledOnce();
});

it("offers request access and cancel request states for knockable replacement rooms", async () => {
  const knock = vi.fn();
  await act(async () =>
    root.render(<RoomUpgradeBanner replacementAction={{ kind: "knock", onAction: knock }} />),
  );
  const knockButton = node.querySelector("button")!;
  expect(knockButton.textContent).toBe("Request access");
  await act(async () => knockButton.click());
  expect(knock).toHaveBeenCalledOnce();

  const cancel = vi.fn();
  await act(async () =>
    root.render(
      <RoomUpgradeBanner
        replacementAction={{ kind: "cancel_knock", pending: false, onAction: cancel }}
      />,
    ),
  );
  expect(node.textContent).toContain("Request pending");
  const cancelButton = node.querySelector("button")!;
  expect(cancelButton.textContent).toBe("Cancel request");
  expect(cancelButton.disabled).toBe(false);
  await act(async () => cancelButton.click());
  expect(cancel).toHaveBeenCalledOnce();
});

it("offers join replacement and disables the button while pending", async () => {
  const join = vi.fn();
  await act(async () =>
    root.render(
      <RoomUpgradeBanner replacementAction={{ kind: "join", pending: true, onAction: join }} />,
    ),
  );
  const button = node.querySelector("button")!;
  expect(button.textContent).toBe("Join replacement");
  expect(button.disabled).toBe(true);
  expect(button.getAttribute("aria-busy")).toBe("true");
});
