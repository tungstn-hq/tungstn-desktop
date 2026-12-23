import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AvatarMotionPolicyProvider } from "@/components/avatar-motion";
import { Avatar } from "./avatar";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { avatarFallbackBackground } from "@/shared/avatar-gradient";

describe("Avatar", () => {
  it("retries a failed thumbnail with the same account's original", () => {
    const src = "mxc://example.org/thumbnail-failed";
    const clientId = "work";
    avatarCache.markError(avatarCacheUrl(src, { clientId, thumbnail: true }));
    const original = avatarCacheUrl(src, { clientId });
    avatarCache.markOk(original);
    const markup = renderToStaticMarkup(createElement(Avatar, { src, clientId }));
    expect(markup).toContain("tungstn-media-playback://media?");
    expect(markup).toContain("clientId=work");
    expect(markup).not.toContain('src="mxc:');
  });
  it("uses the avatar fallback when the Matrix account is unavailable", () => {
    avatarCache.markOk("mxc://matrix.example.org/abc123");
    const markup = renderToStaticMarkup(createElement(Avatar, {
      src: "mxc://matrix.example.org/abc123",
      alt: "Alice",
      fallback: "Alice",
    }));

    expect(markup).not.toContain('src="mxc://matrix.example.org/abc123"');
    expect(markup).toContain('avatar-fallback');
  });

  it("keeps the SDK thumbnail stable beneath autoplay media", () => {
    const thumbnailUrl = avatarCacheUrl("mxc://matrix.example.org/abc123", {
      clientId: "@alice:matrix.example.org",
      size: "lg",
      thumbnail: true,
    });
    const playbackUrl = avatarCacheUrl("mxc://matrix.example.org/abc123", {
      animatedOnly: true,
      clientId: "@alice:matrix.example.org",
      size: "lg",
      thumbnail: false,
    });
    avatarCache.markOk(thumbnailUrl);
    avatarCache.markOk(playbackUrl);

    const markup = renderToStaticMarkup(createElement(
      AvatarMotionPolicyProvider,
      {
        autoplayGifs: true,
        windowActive: true,
        children: createElement(Avatar, {
          src: "mxc://matrix.example.org/abc123",
          alt: "Alice",
          fallback: "Alice",
          clientId: "@alice:matrix.example.org",
          size: "lg",
        }),
      },
    ));

    expect(markup).toContain("tungstn-media-cache://thumbnail?");
    expect(markup).toContain("tungstn-media-playback://media?");
    expect(markup).toContain("source=mxc%3A%2F%2Fmatrix.example.org%2Fabc123");
    expect(markup).toContain("animatedOnly=true");
  });

  it("defaults to SDK-backed static thumbnails", () => {
    const mediaUrl = avatarCacheUrl("mxc://matrix.example.org/abc123", {
      clientId: "@alice:matrix.example.org",
      size: "lg",
      thumbnail: true,
    });
    avatarCache.markOk(mediaUrl);

    const markup = renderToStaticMarkup(createElement(Avatar, {
      src: "mxc://matrix.example.org/abc123",
      alt: "Alice",
      fallback: "Alice",
      clientId: "@alice:matrix.example.org",
      size: "lg",
    }));

    expect(markup).toContain("tungstn-media-cache://thumbnail?");
    expect(markup).toContain("animated=false");
    expect(markup).toContain("source=mxc%3A%2F%2Fmatrix.example.org%2Fabc123");
    expect(markup).toContain("purpose=avatar");
    expect(markup).toContain("method=crop");
    expect(markup).toContain("width=96");
    expect(markup).toContain("height=96");
  });

  it("supports square avatar shape for space tiles", () => {
    const markup = renderToStaticMarkup(createElement(Avatar, {
      src: null,
      alt: "Space",
      fallback: "Space",
      shape: "square",
    }));

    expect(markup).toContain('data-shape="square"');
  });

  it("supports extended avatar sizes", () => {
    const markup = renderToStaticMarkup(createElement(Avatar, {
      src: null,
      alt: "Big",
      fallback: "Big Avatar",
      size: "6xl",
    }));

    expect(markup).toContain('data-size="6xl"');
  });

  it("derives gradient fallback backgrounds from the base color", () => {
    const background = avatarFallbackBackground("#6366f1");
    const markup = renderToStaticMarkup(createElement(Avatar, {
      src: null,
      alt: "Alice",
      fallback: "Alice",
      fallbackColor: "#6366f1",
    }));

    expect(background).toContain("radial-gradient");
    expect(background).toContain("linear-gradient");
    expect(markup).toContain("radial-gradient");
    expect(markup).toContain("text-shadow");
  });

  it("preserves an established fallback label when provided", () => {
    const markup = renderToStaticMarkup(createElement(Avatar, {
      src: null,
      alt: "Alice",
      fallback: "Alice",
      fallbackText: "AL",
    }));

    expect(markup).toContain(">AL</span>");
  });

  it("falls back to CSS color-mix gradients for theme tokens", () => {
    expect(avatarFallbackBackground("var(--color-primary)")).toContain("color-mix");
  });

  it("omits AvatarMotionImage when animation probe already failed or thumbnail fell back to original", () => {
    const src = "mxc://matrix.example.org/static-or-broken";
    const clientId = "@alice:matrix.example.org";
    const thumbnailUrl = avatarCacheUrl(src, { clientId, size: "lg", thumbnail: true });
    const playbackUrl = avatarCacheUrl(src, {
      animatedOnly: true,
      clientId,
      size: "lg",
      thumbnail: false,
    });
    avatarCache.markOk(thumbnailUrl);
    avatarCache.markError(playbackUrl);

    const staticMarkup = renderToStaticMarkup(createElement(AvatarMotionPolicyProvider, {
      autoplayGifs: true,
      windowActive: true,
      children: createElement(Avatar, { src, clientId, size: "lg", alt: "Alice", fallback: "Alice" }),
    }));
    expect(staticMarkup).toContain("tungstn-media-cache://thumbnail?");
    expect(staticMarkup).not.toContain('data-slot="avatar-motion-image"');

    // When thumbnail fails and falls back to original media, motion overlay is also suppressed.
    avatarCache.reset();
    avatarCache.markError(thumbnailUrl);
    avatarCache.markOk(avatarCacheUrl(src, { clientId }));
    const fallbackMarkup = renderToStaticMarkup(createElement(AvatarMotionPolicyProvider, {
      autoplayGifs: true,
      windowActive: true,
      children: createElement(Avatar, { src, clientId, size: "lg", alt: "Alice", fallback: "Alice" }),
    }));
    expect(fallbackMarkup).toContain("tungstn-media-playback://media?");
    expect(fallbackMarkup).not.toContain('data-slot="avatar-motion-image"');
  });
});
