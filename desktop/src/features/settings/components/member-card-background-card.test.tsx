// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import type { CommandErrorCode } from "@/generated/bindings";
import { MemberCardBackgroundCard } from "./member-card-background-card";

function commandError(code: CommandErrorCode, message = "Failed"): CoreCommandError {
  return new CoreCommandError({
    kind: "Other",
    code,
    message,
    httpStatusCode: null,
    matrixErrorCode: null,
    retryAfterMs: null,
  });
}

const mocks = vi.hoisted(() => ({
  savePendingAvatar: vi.fn(),
  removeMemberCardBackground: vi.fn(),
}));

vi.mock("@/shared/avatar-image-service", () => ({
  savePendingAvatar: (...args: unknown[]) => mocks.savePendingAvatar(...args),
}));

vi.mock("@/core/bridge/profile", () => ({
  removeMemberCardBackground: (...args: unknown[]) => mocks.removeMemberCardBackground(...args),
}));

vi.mock("@/shared/image-crop-dialog", () => ({
  ImageCropDialog: ({
    file,
    onConfirm,
  }: {
    file: File | null;
    onConfirm: (edit: { crop: { positionX: number; positionY: number; zoom: number }; file: File; name: string }) => void;
  }) =>
    file
      ? createElement(
          "button",
          {
            type: "button",
            "data-testid": "confirm-crop",
            onClick: () => onConfirm({ crop: { positionX: 0.5, positionY: 0.5, zoom: 1 }, file, name: file.name }),
          },
          "Confirm crop",
        )
      : null,
  ImageEditPreview: () => createElement("div", { "data-testid": "image-edit-preview" }),
}));

vi.mock("@/features/profile", () => ({
  StyledUserName: ({ text }: { text: string }) => createElement("span", null, text),
}));

describe("MemberCardBackgroundCard send-anyway recovery", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.savePendingAvatar.mockReset();
    mocks.removeMemberCardBackground.mockReset();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function renderAndStageImage(onSaved = vi.fn()) {
    await act(async () => {
      root.render(
        createElement(MemberCardBackgroundCard, {
          clientId: "client-1",
          profile: {
            user_id: "@alice:example.org",
            display_name: "Alice",
            avatar_url: null,
            banner_url: null,
            profile_status: null,
            profile_bio: null,
            username_style: null,
            username_style_state: "absent",
            member_card_background: null,
            member_card_background_state: "absent",
          },
          support: "editable",
          onSaved,
          onRetry: vi.fn(),
        }),
      );
    });

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["wallpaper"], "bliss.jpg", { type: "image/jpeg" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const confirmButton = container.querySelector('[data-testid="confirm-crop"]') as HTMLButtonElement;
    await act(async () => {
      confirmButton.click();
    });
    return { file, onSaved };
  }

  function findButton(label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes(label),
    );
  }

  it("offers Send anyway on metadata preparation failures and retries with skipMetadataStripping", async () => {
    const { onSaved } = await renderAndStageImage();
    mocks.savePendingAvatar
      .mockRejectedValueOnce(commandError("ImagePreparationFailed"))
      .mockResolvedValueOnce(undefined);

    await act(async () => {
      findButton("Save changes")?.click();
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Image metadata could not be removed.");
    const sendAnywayButton = findButton("Send anyway");
    expect(sendAnywayButton).toBeDefined();

    await act(async () => {
      sendAnywayButton?.click();
    });

    expect(mocks.savePendingAvatar).toHaveBeenNthCalledWith(
      1,
      { kind: "member-card-background", clientId: "client-1" },
      expect.objectContaining({ name: "bliss.jpg" }),
      undefined,
    );
    expect(mocks.savePendingAvatar).toHaveBeenNthCalledWith(
      2,
      { kind: "member-card-background", clientId: "client-1" },
      expect.objectContaining({ name: "bliss.jpg" }),
      { skipMetadataStripping: true },
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("Member card background updated.");
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it("does not offer Send anyway on non-metadata errors or after a failed bypass attempt", async () => {
    await renderAndStageImage();
    mocks.savePendingAvatar.mockRejectedValueOnce(commandError("MatrixTooLarge", "Too big for server"));

    await act(async () => {
      findButton("Save changes")?.click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Too big for server");
    expect(findButton("Send anyway")).toBeUndefined();

    mocks.savePendingAvatar
      .mockRejectedValueOnce(commandError("ImageUnsupported", "Unsupported"))
      .mockRejectedValueOnce(commandError("ImageUnsupported", "Unsupported"));

    await act(async () => {
      findButton("Save changes")?.click();
    });
    const sendAnyway = findButton("Send anyway");
    expect(sendAnyway).toBeDefined();

    await act(async () => {
      sendAnyway?.click();
    });
    expect(findButton("Send anyway")).toBeUndefined();
  });
});
