// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { SharedSoundboardPackResult, SoundboardPack } from "@/core/types";
import * as clipboard from "@/lib/clipboard";
import {
  SoundboardSharePackDialog,
  parseShareInviteUserIds,
  soundboardRoomMatrixToUrl,
} from "./soundboard-share-pack-dialog";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

function makePersonalPack(overrides: Partial<SoundboardPack> = {}): SoundboardPack {
  return {
    room_id: "!vault:example.org",
    pack_key: "memes",
    display_name: "Meme Pack",
    attribution: null,
    avatar_url: null,
    can_edit: true,
    raw_content_bytes: 512,
    scope: "personal",
    sounds: [
      {
        shortcode: "horn",
        body: "Air Horn",
        url: "mxc://example.org/horn",
        emoji: "📣",
        emoji_url: null,
        volume: 1,
        sha256: "base64:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
        duration_ms: 1200,
        size: 4096,
        mimetype: "audio/ogg",
        has_encrypted_file: false,
      },
    ],
    ...overrides,
  };
}

describe("SoundboardSharePackDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body
      .querySelectorAll('[role="dialog"]')
      .forEach((node) => node.remove());
    vi.restoreAllMocks();
  });

  it("parses comma-, space-, semicolon-, and newline-separated MXIDs with deduplication and formats matrix.to links", () => {
    expect(
      parseShareInviteUserIds(
        " @alice:example.org, @bob:example.org;\n@alice:example.org   @carol:remote.org ",
      ),
    ).toEqual([
      "@alice:example.org",
      "@bob:example.org",
      "@carol:remote.org",
    ]);
    expect(parseShareInviteUserIds("   \n , ; ")).toEqual([]);
    expect(soundboardRoomMatrixToUrl("!shared:example.org")).toBe(
      "https://matrix.to/#/!shared%3Aexample.org",
    );
  });

  it("submits parsed invitees, displays share link with Copy Link clipboard action, and renders partial invite failures", async () => {
    const writeClipboardSpy = vi
      .spyOn(clipboard, "writeClipboardText")
      .mockResolvedValue(undefined);
    const onShare = vi.fn<
      (packKey: string, inviteUserIds: string[]) => Promise<SharedSoundboardPackResult>
    >().mockResolvedValue({
      room_id: "!shared-room:example.org",
      pack_key: "memes",
      created_room: true,
      invited_user_ids: ["@alice:example.org"],
      failed_invites: [
        { user_id: "@unreachable:bad.invalid", message: "Server not found" },
      ],
    });

    await act(async () => {
      root.render(
        <SoundboardSharePackDialog
          open
          onOpenChange={() => undefined}
          pack={makePersonalPack()}
          onShare={onShare}
        />,
      );
    });

    const textarea = document.body.querySelector<HTMLTextAreaElement>(
      '[role="dialog"] textarea',
    );
    expect(textarea).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      setter?.call(textarea, "@alice:example.org, @unreachable:bad.invalid");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const shareBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Share Pack",
    );
    expect(shareBtn).toBeDefined();
    await act(async () => {
      shareBtn?.click();
      await Promise.resolve();
    });

    expect(onShare).toHaveBeenCalledWith("memes", [
      "@alice:example.org",
      "@unreachable:bad.invalid",
    ]);

    const linkBox = document.body.querySelector('[data-slot="soundboard-share-link-box"]');
    expect(linkBox?.textContent).toContain(
      "https://matrix.to/#/!shared-room%3Aexample.org",
    );

    const resultBox = document.body.querySelector('[data-slot="soundboard-share-result"]');
    expect(resultBox?.textContent).toContain("@alice:example.org");
    expect(resultBox?.textContent).toContain("@unreachable:bad.invalid");
    expect(resultBox?.textContent).toContain("Server not found");
    expect(resultBox?.querySelector("p.wrap-anywhere")?.textContent).toContain("@alice:example.org");
    expect(resultBox?.querySelector("li.wrap-anywhere")?.textContent).toContain("@unreachable:bad.invalid");

    const title = document.body.querySelector<HTMLElement>('[role="dialog"] h2');
    expect(title?.className).toContain("min-w-0");
    expect(title?.querySelector("svg")?.getAttribute("class")).toContain("shrink-0");
    expect(title?.querySelector("span.wrap-anywhere")).not.toBeNull();

    const copyBtn = Array.from(linkBox?.querySelectorAll("button") ?? []).find(
      (btn) => btn.textContent?.trim() === "Copy Link",
    );
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn?.click();
      await Promise.resolve();
    });

    expect(writeClipboardSpy).toHaveBeenCalledWith(
      "https://matrix.to/#/!shared-room%3Aexample.org",
    );
    expect(toast.success).toHaveBeenCalled();
  });

  it("shows existing shared room link immediately and labels action Sync & Share when shared_room_id is already set", async () => {
    const onShare = vi.fn().mockResolvedValue({
      room_id: "!existing-shared:example.org",
      pack_key: "memes",
      created_room: false,
      invited_user_ids: [],
      failed_invites: [],
    });

    await act(async () => {
      root.render(
        <SoundboardSharePackDialog
          open
          onOpenChange={() => undefined}
          pack={makePersonalPack({ shared_room_id: "!existing-shared:example.org" })}
          onShare={onShare}
        />,
      );
    });

    expect(
      document.body.querySelector('[data-slot="soundboard-share-link-box"]')?.textContent,
    ).toContain("https://matrix.to/#/!existing-shared%3Aexample.org");

    const syncBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Sync & Share",
    );
    expect(syncBtn).toBeDefined();

    await act(async () => {
      syncBtn?.click();
      await Promise.resolve();
    });

    expect(onShare).toHaveBeenCalledWith("memes", []);
    expect(
      document.body.querySelector('[data-slot="soundboard-share-result"]')?.textContent,
    ).toContain("Latest pack sounds synced to shareable room");
  });
});
