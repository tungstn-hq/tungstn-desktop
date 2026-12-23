// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeClipboardText } from "@/lib/clipboard";
import { AliasManagement } from "@/shared/aliases/alias-management";
import { validateRoomAlias } from "@/shared/aliases/alias-validation";

vi.mock("@/lib/clipboard", () => ({ writeClipboardText: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const roomBridgeMocks = vi.hoisted(() => ({
  addRoomLocalAlias: vi.fn(),
  removeRoomLocalAlias: vi.fn(),
  setRoomCanonicalAlias: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  addRoomLocalAlias: (clientId: string, roomId: string, alias: string) =>
    roomBridgeMocks.addRoomLocalAlias(clientId, roomId, alias),
  removeRoomLocalAlias: (clientId: string, roomId: string, alias: string) =>
    roomBridgeMocks.removeRoomLocalAlias(clientId, roomId, alias),
  setRoomCanonicalAlias: (clientId: string, roomId: string, canonicalAlias?: string | null) =>
    roomBridgeMocks.setRoomCanonicalAlias(clientId, roomId, canonicalAlias),
}));

describe("validateRoomAlias", () => {
  it("validates Matrix room alias format and duplicates", () => {
    const existing = new Set(["#taken:example.org"]);

    expect(validateRoomAlias("", existing)).toBe("empty");
    expect(validateRoomAlias("   ", existing)).toBe("empty");
    expect(validateRoomAlias("room:example.org", existing)).toBe("invalid");
    expect(validateRoomAlias("#room", existing)).toBe("invalid");
    expect(validateRoomAlias("#:example.org", existing)).toBe("invalid");
    expect(validateRoomAlias("#room:", existing)).toBe("invalid");
    expect(validateRoomAlias("#bad room:example.org", existing)).toBe("invalid");
    expect(validateRoomAlias("#room:example.org/path", existing)).toBe("invalid");
    expect(validateRoomAlias("#taken:example.org", existing)).toBe("duplicate");

    expect(validateRoomAlias("#general:example.org", existing)).toBeNull();
    expect(validateRoomAlias("#project/design:example.org:8448", existing)).toBeNull();
    expect(validateRoomAlias("#local:localhost", existing)).toBeNull();
  });
});

describe("AliasManagement", () => {
  const permalink = "https://matrix.to/#/%23project%2Fdesign%3Aexample.org"
    + "?via=first.example.org&via=second.example.org%3A8448";
  const nextPermalink = "https://matrix.to/#/!next%3Aexample.org?via=other.example.org";
  let container: HTMLDivElement;
  let root: Root;
  let onChangedMock: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    onChangedMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    vi.mocked(writeClipboardText).mockReset().mockResolvedValue(undefined);
    vi.mocked(toast.error).mockClear();

    roomBridgeMocks.addRoomLocalAlias.mockReset();
    roomBridgeMocks.removeRoomLocalAlias.mockReset();
    roomBridgeMocks.setRoomCanonicalAlias.mockReset();
    roomBridgeMocks.addRoomLocalAlias.mockResolvedValue(undefined);
    roomBridgeMocks.removeRoomLocalAlias.mockResolvedValue(undefined);
    roomBridgeMocks.setRoomCanonicalAlias.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("lets a read-only member select and copy the complete permalink", async () => {
    await renderAliases({ canEdit: false, permalink });

    const input = container.querySelector<HTMLInputElement>("input[readonly]")!;
    expect(input.labels?.[0]?.textContent).toBe("Permalink");
    expect(input.value).toBe(permalink);
    input.focus();
    expect(document.activeElement).toBe(input);
    input.select();
    expect(input.value.slice(input.selectionStart!, input.selectionEnd!)).toBe(permalink);

    await act(async () => getButton("Copy link")!.click());
    expect(writeClipboardText).toHaveBeenCalledWith(permalink);
    expect(getButton("Copied")).not.toBeNull();

    await renderAliases({ canEdit: false, permalink: nextPermalink });
    expect(getButton("Copy link")).not.toBeNull();
  });

  it("omits the permalink field, label and button when no link is supplied", async () => {
    await renderAliases();
    expect(container.textContent).not.toContain("Permalink");
    expect(container.querySelector("input[readonly]")).toBeNull();
    expect(getButton("Copy link")).toBeNull();
  });

  it("reports a failed copy and allows retrying the same link", async () => {
    vi.mocked(writeClipboardText).mockRejectedValueOnce(new Error("clipboard unavailable"));
    await renderAliases({ permalink });
    await act(async () => getButton("Copy link")!.click());
    expect(toast.error).toHaveBeenCalledWith("Could not copy to clipboard. Please try again.");
    expect(getButton("Copied")).toBeNull();

    await act(async () => getButton("Copy link")!.click());
    expect(getButton("Copied")).not.toBeNull();
  });

  it.each(["success", "failure"])("ignores a late %s after the permalink changes", async (result) => {
    let settle!: () => void;
    vi.mocked(writeClipboardText).mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = result === "success" ? resolve : () => reject(new Error("clipboard unavailable"));
    }));
    await renderAliases({ permalink });
    await act(async () => getButton("Copy link")!.click());
    await renderAliases({ permalink: nextPermalink });
    await act(async () => settle());
    expect(getButton("Copy link")).not.toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("validates new aliases live, supports Enter/Escape, and submits via addLocalAlias", async () => {
    await renderAliases({ altAliases: ["#existing:example.org"] });

    await act(async () => {
      getButton("Add Alias")!.click();
    });

    const aliasInput = getInputByLabelText("Room alias");
    expect(aliasInput).not.toBeNull();
    expect(container.textContent).toContain("Format: #name:server.org");
    expect(getButton("Add Alias")?.disabled).toBe(true);

    // Invalid format shows inline error and disables submit
    await act(async () => {
      setInputValue(aliasInput!, "not-an-alias");
    });
    expect(aliasInput?.getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("#name:server.org");
    expect(getButton("Add Alias")?.disabled).toBe(true);

    // Duplicate local alias shows duplicate error
    await act(async () => {
      setInputValue(aliasInput!, "#existing:example.org");
    });
    expect(aliasInput?.getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("already published");
    expect(getButton("Add Alias")?.disabled).toBe(true);

    // Escape closes the form without calling bridge
    await act(async () => {
      aliasInput?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(getInputByLabelText("Room alias")).toBeNull();
    expect(roomBridgeMocks.addRoomLocalAlias).not.toHaveBeenCalled();

    // Reopen, enter valid alias, and press Enter to submit
    await act(async () => {
      getButton("Add Alias")!.click();
    });
    const reopenedInput = getInputByLabelText("Room alias")!;
    await act(async () => {
      setInputValue(reopenedInput, "#new:example.org");
    });
    expect(reopenedInput.getAttribute("aria-invalid")).toBeNull();
    expect(getButton("Add Alias")?.disabled).toBe(false);

    await act(async () => {
      reopenedInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.addRoomLocalAlias).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "#new:example.org",
      );
    });
    expect(roomBridgeMocks.setRoomCanonicalAlias).not.toHaveBeenCalled();
    expect(onChangedMock).toHaveBeenCalledTimes(1);
    expect(getInputByLabelText("Room alias")).toBeNull();
  });

  it("supports adding an alias as primary and still refreshes if setting canonical fails", async () => {
    await renderAliases();

    await act(async () => {
      getButton("Add Alias")!.click();
    });
    const aliasInput = getInputByLabelText("Room alias")!;
    const primarySwitch = container.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(primarySwitch.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      setInputValue(aliasInput, "#main:example.org");
      primarySwitch.click();
    });
    expect(primarySwitch.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      getButton("Add Alias")!.click();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.addRoomLocalAlias).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "#main:example.org",
      );
      expect(roomBridgeMocks.setRoomCanonicalAlias).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "#main:example.org",
      );
    });
    expect(onChangedMock).toHaveBeenCalledTimes(1);

    // Now test failure on the second step (setCanonicalAlias) after addLocalAlias succeeds
    roomBridgeMocks.setRoomCanonicalAlias.mockRejectedValueOnce(new Error("forbidden"));
    await act(async () => {
      getButton("Add Alias")!.click();
    });
    await act(async () => {
      setInputValue(getInputByLabelText("Room alias")!, "#second:example.org");
      container.querySelector<HTMLButtonElement>('button[role="switch"]')!.click();
    });
    await act(async () => {
      getButton("Add Alias")!.click();
    });

    await vi.waitFor(() => {
      expect(onChangedMock).toHaveBeenCalledTimes(2);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("forbidden");
  });

  it("promotes a local alias to primary and clears primary via the star toggle", async () => {
    await renderAliases({
      canonicalAlias: "#main:example.org",
      altAliases: ["#main:example.org", "#alt:example.org"],
    });

    const primaryButton = getButton("Primary")!;
    const setPrimaryButton = getButton("Set primary")!;
    expect(primaryButton.getAttribute("aria-pressed")).toBe("true");
    expect(setPrimaryButton.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      setPrimaryButton.click();
    });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomCanonicalAlias).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "#alt:example.org",
      );
    });

    await act(async () => {
      primaryButton.click();
    });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomCanonicalAlias).toHaveBeenLastCalledWith(
        "client-1",
        "!room:example.org",
        null,
      );
    });
    expect(onChangedMock).toHaveBeenCalledTimes(2);
  });

  it("sets a custom canonical alias via the Canonical alias dropdown flow", async () => {
    await renderAliases({
      altAliases: ["#local:example.org"],
    });

    const trigger = getCanonicalSelectTrigger()!;
    expect(trigger.textContent).toContain("None");

    await selectOption(trigger, "Custom address…");
    const customInput = getInputByLabelText("Custom canonical alias")!;
    expect(customInput).not.toBeNull();
    expect(customInput.placeholder).toBe("#room:example.org");
    expect(getButton("Save")?.disabled).toBe(true);

    // Invalid custom alias shows error and keeps Save disabled
    await act(async () => {
      setInputValue(customInput, "invalid");
    });
    expect(customInput.getAttribute("aria-invalid")).toBe("true");
    expect(getButton("Save")?.disabled).toBe(true);

    // Valid custom alias saves via setCanonicalAlias
    await act(async () => {
      setInputValue(customInput, "#main:example.org");
    });
    expect(getButton("Save")?.disabled).toBe(false);

    await act(async () => {
      getButton("Save")!.click();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomCanonicalAlias).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "#main:example.org",
      );
    });
    expect(onChangedMock).toHaveBeenCalled();
    expect(getInputByLabelText("Custom canonical alias")).toBeNull();
  });

  it("saves known canonical selections and None directly from the dropdown", async () => {
    await renderAliases({
      canonicalAlias: "#main:example.org",
      altAliases: ["#main:example.org", "#other:example.org"],
    });

    const trigger = getCanonicalSelectTrigger()!;
    await selectOption(trigger, "#other:example.org");
    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomCanonicalAlias).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "#other:example.org",
      );
    });

    await selectOption(trigger, "None");
    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomCanonicalAlias).toHaveBeenLastCalledWith(
        "client-1",
        "!room:example.org",
        null,
      );
    });
  });

  it("copies an alias from the addresses list via clipboard", async () => {
    await renderAliases({
      canonicalAlias: "#main:example.org",
      altAliases: ["#main:example.org"],
    });

    const copyAliasButton = getIconButton("Copy #main:example.org")!;
    expect(copyAliasButton).not.toBeNull();

    await act(async () => {
      copyAliasButton.click();
    });

    expect(writeClipboardText).toHaveBeenCalledWith("#main:example.org");
    expect(copyAliasButton.textContent).toContain("Copied");
  });

  it("requires AlertDialog confirmation before removing a local alias", async () => {
    await renderAliases({
      canonicalAlias: "#old:example.org",
      altAliases: ["#old:example.org"],
    });

    await act(async () => {
      getIconButton("Remove #old:example.org")!.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Remove "#old:example.org"?');
    expect(dialog?.textContent).toContain("clears it as the primary address");

    // Cancel does not call removeLocalAlias
    await act(async () => {
      getButton("Cancel", dialog!)!.click();
    });
    expect(roomBridgeMocks.removeRoomLocalAlias).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    // Reopen and confirm removes the alias
    await act(async () => {
      getIconButton("Remove #old:example.org")!.click();
    });
    const reopenedDialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await act(async () => {
      getButton("Remove", reopenedDialog)!.click();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.removeRoomLocalAlias).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "#old:example.org",
      );
    });
    expect(onChangedMock).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("shows a search filter only when more than 8 addresses exist and filters rows", async () => {
    const eightAliases = Array.from({ length: 8 }, (_, index) => `#room-${index + 1}:example.org`);
    await renderAliases({ altAliases: eightAliases });
    expect(getInputByLabel("Filter addresses")).toBeNull();

    const nineAliases = [...eightAliases, "#design-team:example.org"];
    await renderAliases({ altAliases: nineAliases });
    const filterInput = getInputByLabel("Filter addresses")!;
    expect(filterInput).not.toBeNull();

    await act(async () => {
      setInputValue(filterInput, "DESIGN");
    });
    expect(container.textContent).toContain("#design-team:example.org");
    expect(container.textContent).not.toContain("#room-1:example.org");

    await act(async () => {
      setInputValue(filterInput, "no-such-room");
    });
    expect(container.textContent).toContain("No addresses match that filter.");
  });

  it("hides mutating controls in read-only mode while keeping copy actions enabled", async () => {
    await renderAliases({
      canEdit: false,
      canonicalAlias: "#main:example.org",
      altAliases: ["#main:example.org", "#alt:example.org"],
      permalink,
    });

    expect(getButton("Add Alias")).toBeNull();
    expect(getButton("Primary")).toBeNull();
    expect(getButton("Set primary")).toBeNull();
    expect(getIconButton("Remove #main:example.org")).toBeNull();
    expect(getIconButton("Remove #alt:example.org")).toBeNull();
    expect(getCanonicalSelectTrigger()?.disabled).toBe(true);

    const copyAliasButton = getIconButton("Copy #main:example.org")!;
    expect(copyAliasButton.disabled).toBe(false);
    await act(async () => {
      copyAliasButton.click();
    });
    expect(writeClipboardText).toHaveBeenCalledWith("#main:example.org");

    const copyPermalinkButton = getButton("Copy link")!;
    expect(copyPermalinkButton.disabled).toBe(false);
    await act(async () => {
      copyPermalinkButton.click();
    });
    expect(writeClipboardText).toHaveBeenLastCalledWith(permalink);
  });

  it("renders SettingsPanel, SettingsControlRow, and unified card without SettingsFieldRow boxes", async () => {
    await renderAliases({
      canonicalAlias: "#remote:other.org",
      altAliases: ["#local:example.org"],
      permalink,
    });

    expect(container.querySelector("[data-settings-subheading]")?.textContent).toBe("Aliases");
    expect(container.querySelector("[data-settings-group]")).not.toBeNull();
    expect(container.querySelectorAll("[data-settings-control-row]")).toHaveLength(2);

    // Remote canonical alias is not removable, local alias is removable
    expect(getIconButton("Remove #remote:other.org")).toBeNull();
    expect(getIconButton("Remove #local:example.org")).not.toBeNull();

    // No legacy SettingsFieldRow boxes (bg-background/40) anywhere in AliasManagement
    const legacyFieldRows = Array.from(container.querySelectorAll<HTMLElement>("*")).filter((el) =>
      el.className.includes("bg-background/40"),
    );
    expect(legacyFieldRows).toHaveLength(0);
  });

  it("renders space-scoped copy when scope='space' and resets filter/copy state across client switches", async () => {
    await renderAliases({
      scope: "space",
      permalink,
      altAliases: Array.from({ length: 9 }, (_, i) => `#space-${i + 1}:example.org`),
    });

    expect(container.textContent).toContain("Manage space addresses used for sharing and discovery.");
    expect(container.textContent).toContain("main space address");
    expect(container.textContent).toContain("Shareable matrix.to link for this space.");

    await act(async () => {
      getButton("Add Alias")!.click();
    });
    expect(getInputByLabelText("Space alias")).not.toBeNull();
    expect(container.textContent).toContain("main address shown for the space");

    const filterInput = getInputByLabel("Filter addresses")!;
    await act(async () => {
      setInputValue(filterInput, "space-9");
    });
    expect(container.textContent).toContain("#space-9:example.org");
    expect(container.textContent).not.toContain("#space-1:example.org");

    // Switching clientId with the same roomId resets filter & form state.
    await renderAliases({
      clientId: "client-2",
      scope: "space",
      permalink,
      altAliases: Array.from({ length: 9 }, (_, i) => `#space-${i + 1}:example.org`),
    });
    expect(getInputByLabelText("Space alias")).toBeNull();
    expect(container.textContent).toContain("#space-1:example.org");
  });

  async function renderAliases(
    overrides: Partial<Parameters<typeof AliasManagement>[0]> = {},
  ): Promise<void> {
    await act(async () => {
      root.render(
        createElement(AliasManagement, {
          altAliases: [],
          canEdit: true,
          canonicalAlias: null,
          clientId: "client-1",
          onChanged: async () => {
            await onChangedMock();
          },
          permalink: null,
          roomId: "!room:example.org",
          ...overrides,
        }),
      );
    });
  }

  function getCanonicalSelectTrigger(): HTMLButtonElement | null {
    const label = Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
      (item) => item.textContent?.trim() === "Canonical alias",
    );
    if (!label?.htmlFor) return null;
    return container.querySelector<HTMLButtonElement>(`#${CSS.escape(label.htmlFor)}`);
  }

  function getInputByLabel(label: string): HTMLInputElement | null {
    return container.querySelector<HTMLInputElement>(`input[aria-label='${label}']`);
  }

  function getInputByLabelText(labelText: string): HTMLInputElement | null {
    const label = Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
      (item) => item.textContent?.trim() === labelText,
    );
    if (!label?.htmlFor) return null;
    return container.querySelector<HTMLInputElement>(`#${CSS.escape(label.htmlFor)}`);
  }

  function getButton(label: string, scope: ParentNode = container): HTMLButtonElement | null {
    return (
      Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
  }

  function getIconButton(label: string): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`);
  }

  async function selectOption(trigger: HTMLButtonElement, label: string): Promise<void> {
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent?.trim() === label,
    );
    expect(option).toBeDefined();
    await act(async () => {
      option?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
  }
});

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      data: value,
      inputType: "insertText",
    }),
  );
}
