// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmoticonUsage, type EmoticonPack } from "@/core/types";
import { EmoticonBatchAddPanel } from "./emoticon-batch-add-panel";
import { EmoticonPackCard } from "./emoticon-pack-card";

function makePack(): EmoticonPack {
  return {
    id: "pack-1",
    state_key: "pack-1",
    name: "Party Pack",
    avatar_url: null,
    usage: EmoticonUsage.All,
    emoticons: [],
    image_pack: {
      id: "pack-1",
      state_key: "pack-1",
      display_name: "Party Pack",
      avatar_url: null,
      usage: EmoticonUsage.All,
      images: [],
    },
  };
}

describe("Emoticon upload grant cleanup", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    Reflect.deleteProperty(window, "electronAPI");
  });

  function getButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
  }

  it("discards upload grants for non-image files filtered out by EmoticonBatchAddPanel", async () => {
    const pickUploadFiles = vi.fn().mockResolvedValue([
      {
        grantId: "grant-non-image",
        filename: "readme.bin",
        mimeType: "application/octet-stream",
        size: 4,
      },
      {
        grantId: "grant-valid-image",
        filename: "smile.png",
        mimeType: "image/png",
        size: 4,
      },
    ]);
    const readPickedFileChunk = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3, 4]));
    const discardUploadFile = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "electronAPI", {
      value: { pickUploadFiles, readPickedFileChunk, discardUploadFile },
      configurable: true,
      writable: true,
    });

    await act(async () => {
      root.render(
        <EmoticonBatchAddPanel
          packUsage={EmoticonUsage.All}
          existingShortcodes={new Set()}
          onUploadItem={vi.fn().mockResolvedValue(undefined)}
          onComplete={vi.fn().mockResolvedValue(undefined)}
          onCancel={vi.fn()}
          onError={vi.fn()}
        />,
      );
    });

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      fileInput.click();
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(discardUploadFile).toHaveBeenCalledExactlyOnceWith("grant-non-image");
    expect(container.textContent).not.toContain("readme.bin");
    expect(container.querySelector<HTMLInputElement>('input[value="smile"]')).not.toBeNull();
  });

  it("discards and clears the staged pack icon grant when pressing Escape in EmoticonPackCard", async () => {
    const pickUploadFiles = vi.fn().mockResolvedValue([
      {
        grantId: "grant-pack-icon",
        filename: "pack-icon.png",
        mimeType: "image/png",
        size: 4,
      },
    ]);
    const readPickedFileChunk = vi.fn().mockResolvedValue(new Uint8Array([137, 80, 78, 71]));
    const discardUploadFile = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "electronAPI", {
      value: { pickUploadFiles, readPickedFileChunk, discardUploadFile },
      configurable: true,
      writable: true,
    });

    const onUpdatePack = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <EmoticonPackCard
          pack={makePack()}
          busyKey={null}
          setBusyKey={vi.fn()}
          onChanged={vi.fn().mockResolvedValue(undefined)}
          onError={vi.fn()}
          onUpdatePack={onUpdatePack}
          onDeletePack={vi.fn().mockResolvedValue(undefined)}
          onUploadItem={vi.fn().mockResolvedValue(undefined)}
          editPackLabel="Edit Pack"
          savePackLabel="Save Pack"
          renderItem={() => null}
        />,
      );
    });

    await act(async () => {
      getButton("Edit Pack")!.click();
    });

    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      fileInput.click();
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("pack-icon.png");

    const packNameLabel = Array.from(container.querySelectorAll<HTMLLabelElement>("label")).find(
      (label) => label.textContent?.trim() === "Pack name",
    )!;
    const packNameInput = container.querySelector<HTMLInputElement>(
      `#${CSS.escape(packNameLabel.htmlFor)}`,
    )!;
    await act(async () => {
      packNameInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(discardUploadFile).toHaveBeenCalledExactlyOnceWith("grant-pack-icon");
    expect(getButton("Save Pack")).toBeNull();

    await act(async () => {
      getButton("Edit Pack")!.click();
    });
    expect(container.textContent).not.toContain("pack-icon.png");
    await act(async () => {
      getButton("Save Pack")!.click();
    });

    expect(onUpdatePack).toHaveBeenCalledExactlyOnceWith({
      name: "Party Pack",
      usage: EmoticonUsage.All,
      file: null,
    });
  });
});
