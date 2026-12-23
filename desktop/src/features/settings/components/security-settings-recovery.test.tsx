// @vitest-environment happy-dom

import { createElement, type ComponentProps } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecurityState } from "@/core/types";
import {
  RemoveSessionDialog,
  SessionCleanupDialog,
} from "./security-settings-dialogs";
import { SecurityEncryptionPanel } from "./security-settings-panels";

const healthy: SecurityState = {
  device_verification: "verified",
  can_verify_with_another_device: true,
  cross_signing_identity_exists: true,
  cross_signing_private_keys: "complete",
  recovery: "enabled",
  backup: "enabled",
  remote_backup: "present",
  recovery_setup: "change_key",
};

function panel(
  state: SecurityState,
  actions: Partial<ComponentProps<typeof SecurityEncryptionPanel>> = {},
) {
  return createElement(SecurityEncryptionPanel, {
    activeClientId: "client",
    securityState: state,
    loadError: null,
    loading: false,
    onSetup: vi.fn(),
    onRefresh: vi.fn(),
    ...actions,
  });
}

describe("Security recovery UX", () => {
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
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "electronAPI");
    Reflect.deleteProperty(document, "execCommand");
  });

  it("maps generated recovery states to explicit actions", async () => {
    await act(async () => { root.render(panel(healthy)); });
    expect(container.textContent).toContain("View recovery key options");

    await act(async () => {
      root.render(panel({ ...healthy, recovery: "incomplete", recovery_setup: "recover" }));
    });
    expect(container.textContent).toContain("Use recovery key");

    await act(async () => {
      root.render(panel({ ...healthy, recovery: "disabled", remote_backup: "absent", recovery_setup: "create_key" }));
    });
    expect(container.textContent).toContain("Save recovery key");
  });

  it("creates the first key when automatic backup already exists", async () => {
    const onSetup = vi.fn();
    await act(async () => {
      root.render(panel({ ...healthy, recovery: "disabled", recovery_setup: "create_key" }, {
        onSetup,
      }));
    });
    const enable = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent === "Save recovery key");
    expect(enable).toBeDefined();
    await act(async () => { enable?.click(); });
    expect(onSetup).toHaveBeenCalledExactlyOnceWith("save_recovery");
    expect(container.textContent).not.toContain("Use recovery key");
  });

  it("explains an inaccessible backup without offering creation or a nonexistent recovery key", async () => {
    await act(async () => {
      root.render(panel({ ...healthy, recovery: "disabled", recovery_setup: "reconnect_backup" }));
    });
    expect(container.textContent).toContain("Set up recovery from a device that can access that backup");
    expect(container.textContent).not.toContain("Use recovery key");
    expect([...container.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Security details"]);
  });

  it.each(["unavailable", undefined, "future_capability"])(
    "offers only retry for unavailable or unrecognized capability %s",
    async (capability) => {
      const onRefresh = vi.fn();
      await act(async () => {
        root.render(panel({ ...healthy, recovery_setup: capability } as SecurityState, { onRefresh }));
      });
      expect(container.textContent).toContain("Recovery options could not be checked");
      expect(container.textContent).not.toContain("View recovery key options");
      const retry = Array.from(container.querySelectorAll("button"))
        .find((button) => button.textContent === "Retry");
      await act(async () => { retry?.click(); });
      expect(onRefresh).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])("keeps confirmation reachable with another device available: %s", async (canVerify) => {
    const onSetup = vi.fn();
    await act(async () => {
      root.render(panel({
        ...healthy,
        device_verification: "unverified",
        can_verify_with_another_device: canVerify,
        cross_signing_private_keys: "missing",
        recovery: "disabled",
        recovery_setup: "verify_device",
      }, { onSetup }));
    });
    const confirm = [...container.querySelectorAll("button")].find((button) => button.textContent === "Confirm this device");
    expect(confirm).toBeDefined();
    await act(async () => { confirm!.click(); });
    expect(onSetup).toHaveBeenCalledExactlyOnceWith();
  });

  it("keeps long alert actions content-sized and wrapping", async () => {
    const onCancel = vi.fn();
    await act(async () => {
      root.render(createElement(SessionCleanupDialog, {
        open: true,
        title: "Sign out all other sessions?",
        description: "Enter your password to confirm.",
        passwordInputId: "cleanup-password",
        password: "",
        isBusy: false,
        submitLabel: "Sign out all other sessions",
        busyLabel: "Signing out…",
        submitDisabled: false,
        onPasswordChange: vi.fn(),
        onConfirm: vi.fn(),
        onCancel,
      }));
    });

    const footer = document.body.querySelector("[data-slot='alert-dialog-footer']");
    const removeButton = Array.from(document.body.querySelectorAll("button"))
      .find((button) => button.textContent === "Sign out all other sessions");
    expect(footer?.classList.contains("sm:flex-wrap")).toBe(true);
    expect(footer?.classList.contains("group-data-[size=sm]/alert-dialog-content:grid-cols-2"))
      .toBe(false);
    expect(removeButton?.classList.contains("bg-destructive")).toBe(true);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        code: "Escape",
        key: "Escape",
      }));
    });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("keeps a busy session-cleanup alert open on Escape", async () => {
    const onCancel = vi.fn();
    await act(async () => {
      root.render(createElement(SessionCleanupDialog, {
        open: true,
        title: "Sign out all other sessions?",
        description: "Enter your password to confirm.",
        passwordInputId: "busy-cleanup-password",
        password: "secret",
        isBusy: true,
        submitLabel: "Sign out all other sessions",
        busyLabel: "Signing out…",
        submitDisabled: true,
        onPasswordChange: vi.fn(),
        onConfirm: vi.fn(),
        onCancel,
      }));
    });

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        code: "Escape",
        key: "Escape",
      }));
    });
    expect(onCancel).not.toHaveBeenCalled();
    expect(document.body.querySelector("[role='alertdialog']")).not.toBeNull();
  });

  it("keeps the remove-session dialog close button square instead of applying action min-height overrides", async () => {
    await act(async () => {
      root.render(createElement(RemoveSessionDialog, {
        device: {
          device_id: "OTHER",
          display_name: "Test laptop",
          is_current: false,
          last_seen_ts: 1,
          last_seen_ip: null,
          verification_state: "unverified",
        },
        password: "",
        isRemoving: false,
        onOpenChange: vi.fn(),
        onPasswordChange: vi.fn(),
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      }));
    });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']");
    const closeButton = dialog?.querySelector<HTMLButtonElement>("[data-slot='dialog-close']");
    expect(dialog?.className).toContain("[&_button:not([data-slot=dialog-close])]:min-h-9");
    expect(dialog?.className).not.toContain("[&_button]:min-h-9");
    expect(closeButton).not.toBeNull();
    expect(closeButton?.className).toContain("h-7");
    expect(closeButton?.className).toContain("w-7");
  });
});
