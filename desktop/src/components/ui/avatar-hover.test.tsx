// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AvatarInteractionTrigger,
  AvatarMotionPolicyProvider,
} from "@/components/avatar-motion";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { Avatar } from "./avatar";

const AVATAR_MXC = "mxc://matrix.example.org/hover-avatar";
const CLIENT_ID = "@alice:matrix.example.org";

describe("Avatar hover playback", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    avatarCache.reset();
    (
      globalThis as typeof globalThis & {
        IS_REACT_ACT_ENVIRONMENT?: boolean;
      }
    ).IS_REACT_ACT_ENVIRONMENT = true;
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

  it("layers SDK original media over a static thumbnail while hovered", async () => {
    const thumbnailUrl = avatarCacheUrl(AVATAR_MXC, {
      clientId: CLIENT_ID,
      size: "md",
      thumbnail: true,
    });
    avatarCache.markOk(thumbnailUrl);

    await act(async () => {
      root.render(createElement(Avatar, {
        alt: "Alice",
        clientId: CLIENT_ID,
        fallback: "Alice",
        size: "md",
        src: AVATAR_MXC,
      }));
    });

    const avatar = container.querySelector<HTMLElement>(
      '[data-slot="avatar"]',
    );
    expect(avatar?.querySelector("img")?.getAttribute("src")).toContain(
      "tungstn-media-cache://thumbnail",
    );
    expect(
      avatar?.querySelector('[data-slot="avatar-motion-image"]'),
    ).toBeNull();

    await act(async () => {
      avatar?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });

    const hoverImage = avatar?.querySelector<HTMLImageElement>(
      '[data-slot="avatar-motion-image"]',
    );
    expect(hoverImage?.getAttribute("src")).toContain(
      "tungstn-media-playback://media",
    );
    expect(hoverImage?.getAttribute("src")).toContain("animatedOnly=true");
    expect(hoverImage?.getAttribute("src")).toContain(
      "animationProbeVersion=2",
    );
    expect(hoverImage?.className).toContain("bg-inherit");
    expect(hoverImage?.className).toContain("opacity-0");

    await act(async () => {
      hoverImage?.dispatchEvent(new Event("load"));
    });
    expect(hoverImage?.className).toContain("opacity-100");
  });

  it("accepts hover playback from a containing row", async () => {
    const thumbnailUrl = avatarCacheUrl(AVATAR_MXC, {
      clientId: CLIENT_ID,
      size: "md",
      thumbnail: true,
    });
    avatarCache.markOk(thumbnailUrl);

    await act(async () => {
      root.render(createElement(
        AvatarInteractionTrigger,
        null,
        createElement(
          "button",
          { type: "button" },
          createElement(Avatar, {
            alt: "Alice",
            clientId: CLIENT_ID,
            fallback: "Alice",
            size: "md",
            src: AVATAR_MXC,
          }),
        ),
      ));
    });

    const row = container.querySelector("button");
    expect(container.firstElementChild).toBe(row);
    expect(
      row?.querySelector('[data-slot="avatar-motion-image"]'),
    ).toBeNull();

    await act(async () => {
      row?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });

    const hoverImage = container.querySelector<HTMLImageElement>(
      '[data-slot="avatar-motion-image"]',
    );
    expect(hoverImage?.getAttribute("src")).toContain(
      "tungstn-media-playback://media",
    );
    expect(hoverImage?.getAttribute("src")).toContain("animatedOnly=true");
    expect(hoverImage?.getAttribute("src")).toContain(
      "animationProbeVersion=2",
    );
  });

  it("autoplays only while both the preference and window are active", async () => {
    const thumbnailUrl = avatarCacheUrl(AVATAR_MXC, {
      clientId: CLIENT_ID,
      size: "md",
      thumbnail: true,
    });
    avatarCache.markOk(thumbnailUrl);

    const renderWithPolicy = async (
      autoplayGifs: boolean,
      windowActive: boolean,
    ) => {
      await act(async () => {
        root.render(createElement(AvatarMotionPolicyProvider, {
          autoplayGifs,
          windowActive,
          children: createElement(Avatar, {
            alt: "Alice",
            clientId: CLIENT_ID,
            fallback: "Alice",
            size: "md",
            src: AVATAR_MXC,
          }),
        }));
      });
    };

    await renderWithPolicy(false, true);
    expect(
      container.querySelector('[data-slot="avatar-motion-image"]'),
    ).toBeNull();

    await renderWithPolicy(true, false);
    expect(
      container.querySelector('[data-slot="avatar-motion-image"]'),
    ).toBeNull();

    await renderWithPolicy(true, true);
    expect(
      container.querySelector('[data-slot="avatar-motion-image"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('img[alt="Alice"]')?.getAttribute("src"),
    ).toContain("tungstn-media-cache://thumbnail");
  });
    it("uses one named native control for an actionable avatar and keeps decoration unfocusable", async () => {
        let clicks = 0;
        await act(async () => root.render(createElement(Avatar, {
            alt: "Alice", fallback: "Alice", onClick: () => { clicks += 1; },
        })));
        const button = container.querySelector<HTMLButtonElement>('[data-slot="avatar"]')!;
        expect(button.tagName).toBe("BUTTON");
        expect(button.type).toBe("button");
        expect(button.getAttribute("aria-label")).toBe("Alice");
        button.focus();
        expect(document.activeElement).toBe(button);
        await act(async () => button.click());
        expect(clicks).toBe(1);
        await act(async () => root.render(createElement("button", {}, createElement(Avatar, { alt: "", fallback: "Alice" }))));
        expect(container.querySelectorAll("button")).toHaveLength(1);
        expect(container.querySelector('[data-slot="avatar"]')?.tagName).toBe("SPAN");
    });

  it("suppresses AvatarMotionImage after 204/error and does not remount it on subsequent hover", async () => {
    const thumbnailUrl = avatarCacheUrl(AVATAR_MXC, {
      clientId: CLIENT_ID,
      size: "md",
      thumbnail: true,
    });
    avatarCache.markOk(thumbnailUrl);

    await act(async () => {
      root.render(createElement(Avatar, {
        alt: "Alice",
        clientId: CLIENT_ID,
        fallback: "Alice",
        size: "md",
        src: AVATAR_MXC,
      }));
    });

    const avatar = container.querySelector<HTMLElement>('[data-slot="avatar"]')!;

    await act(async () => {
      avatar.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    const motionImg = avatar.querySelector<HTMLImageElement>('[data-slot="avatar-motion-image"]');
    expect(motionImg).not.toBeNull();

    // Simulate 204 No Content / error response on the animation probe.
    await act(async () => {
      motionImg!.dispatchEvent(new Event("error"));
    });
    expect(avatar.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();

    // Pointer leave + re-enter must not remount AvatarMotionImage.
    await act(async () => {
      avatar.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
    });
    await act(async () => {
      avatar.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    expect(avatar.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();
  });

  it("suppresses AvatarMotionImage when falling back to original media or when image load failed", async () => {
    const thumbnailUrl = avatarCacheUrl(AVATAR_MXC, {
      clientId: CLIENT_ID,
      size: "md",
      thumbnail: true,
    });
    const originalUrl = avatarCacheUrl(AVATAR_MXC, {
      clientId: CLIENT_ID,
    });
    avatarCache.markError(thumbnailUrl);
    avatarCache.markOk(originalUrl);

    await act(async () => {
      root.render(createElement(Avatar, {
        alt: "Alice",
        clientId: CLIENT_ID,
        fallback: "Alice",
        size: "md",
        src: AVATAR_MXC,
      }));
    });

    const avatar = container.querySelector<HTMLElement>('[data-slot="avatar"]')!;
    await act(async () => {
      avatar.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    });
    expect(avatar.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();

    // Also suppressed when skipImage is true (both thumbnail and original failed).
    avatarCache.markError(originalUrl);
    await act(async () => {
      root.render(createElement(AvatarMotionPolicyProvider, {
        autoplayGifs: true,
        windowActive: true,
        children: createElement(Avatar, {
          alt: "Alice",
          clientId: CLIENT_ID,
          fallback: "Alice",
          size: "md",
          src: AVATAR_MXC,
        }),
      }));
    });
    expect(container.querySelector('[data-slot="avatar-motion-image"]')).toBeNull();
  });

});
