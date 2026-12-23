// @vitest-environment happy-dom
import { StrictMode, act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupTextMessageElectronApi,
  cleanupTextMessageTestRoot,
  createTextMessageTestRoot,
  installResizeObserverMock,
  installTextMessageElectronApi,
  mockClearEmbedSession,
  mockFetchUrlPreview,
  mockOpenExternal,
  resetTextMessageRendererMocks,
  restoreResizeObserverMock,
  type ResizeObserverMockState,
  type TextMessageTestRoot,
} from "./text-message-test-harness";
import { clearAccountRendererState } from "@/stores/account-renderer-state";
import { EMBED_IDLE_CLEANUP_DELAY_MS } from "./text/link-preview-cache";
import { clearTextMessageLinkPreviewCache } from "./text/link-preview";
import { TextMessage } from "./text-message";

type HappyDomWindow = Window & {
  happyDOM?: {
    settings: {
      navigation: {
        disableChildFrameNavigation: boolean;
      };
    };
  };
};

const DATA_JPEG = "data:image/jpeg;base64,/9j/";
const DATA_WEBP = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";

function baseTextProps(overrides: Partial<Parameters<typeof TextMessage>[0]> = {}) {
  return {
    clientId: "client-1",
    roomId: "!room:example",
    eventId: "$event-default",
    body: "",
    formattedBody: null,
    format: null,
    autoplayGifs: true,
    collapseImagesByDefault: false,
    previewMedia: true,
    previewUrls: true,
    roomEmoticonMap: new Map(),
    mentionedUserIds: [],
    roomMention: false,
    ...overrides,
  };
}

describe("TextMessage link previews", () => {
  let testRoot: TextMessageTestRoot;
  let resizeObserverMock: ResizeObserverMockState;
  let previousDisableChildFrameNavigation: boolean | undefined;

  beforeEach(() => {
    const happyDomNavigation = (window as HappyDomWindow).happyDOM?.settings.navigation;
    if (happyDomNavigation) {
      previousDisableChildFrameNavigation = happyDomNavigation.disableChildFrameNavigation;
      happyDomNavigation.disableChildFrameNavigation = true;
    }
    testRoot = createTextMessageTestRoot();
    resetTextMessageRendererMocks();
    clearTextMessageLinkPreviewCache();
    installTextMessageElectronApi();
    resizeObserverMock = installResizeObserverMock();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await cleanupTextMessageTestRoot(testRoot);
    restoreResizeObserverMock(resizeObserverMock);
    cleanupTextMessageElectronApi();
    clearTextMessageLinkPreviewCache();
    const happyDomNavigation = (window as HappyDomWindow).happyDOM?.settings.navigation;
    if (happyDomNavigation && previousDisableChildFrameNavigation !== undefined) {
      happyDomNavigation.disableChildFrameNavigation = previousDisableChildFrameNavigation;
    }
    previousDisableChildFrameNavigation = undefined;
  });

  it.each([
    "https://youtu.be/marQriyYulo?t=740",
    "https://youtube.com/watch?v=marQriyYulo&t=740",
    "https://www.youtube.com/watch?v=marQriyYulo&t=740",
    "https://music.youtube.com/watch?v=marQriyYulo&t=740",
  ])("renders a YouTube preview with verified embed_url and strict iframe sandbox for %s", async (youtubeUrl) => {
    const embedUrl =
      "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1&start=740";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: "https://www.youtube.com/watch?v=marQriyYulo",
      title: "The anatomy of the narcissistic BOSS",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: "DoctorRamani",
      embed_url: embedUrl,
    });

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, baseTextProps({ eventId: "$youtube-start", body: youtubeUrl })),
      );
    });

    await vi.waitFor(() => {
      expect(testRoot.container.querySelector("[data-timeline-url-preview='ready']")).not.toBeNull();
    });

    expect(testRoot.container.querySelector<HTMLImageElement>("img")?.getAttribute("src")).toBe(DATA_WEBP);
    expect(mockFetchUrlPreview).toHaveBeenCalledWith(youtubeUrl);

    const playButton = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label^="Play "]');
    expect(playButton).not.toBeNull();
    await act(async () => {
      playButton?.click();
    });

    const iframe = testRoot.container.querySelector<HTMLIFrameElement>("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.src).toBe(embedUrl);
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(iframe?.allow).toBe("autoplay; picture-in-picture");
    expect(iframe?.getAttribute("allow")).toBe("autoplay; picture-in-picture");
    expect(iframe?.hasAttribute("allowfullscreen")).toBe(false);
    expect(iframe?.referrerPolicy).toBe("no-referrer");
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe?.hasAttribute("credentialless")).toBe(true);
    expect((iframe as (HTMLIFrameElement & { credentialless?: boolean }) | null)?.credentialless).toBe(true);
  });

  it("sets credentialless before assigning iframe src even under React StrictMode", async () => {
    const youtubeUrl = "https://youtu.be/marQriyYulo?t=740";
    const expectedSrc =
      "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1&start=740";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: "https://www.youtube.com/watch?v=marQriyYulo",
      title: "StrictMode credentialless ordering",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: "DoctorRamani",
      embed_url: expectedSrc,
    });

    const srcAssignments: Array<{
      value: string;
      credentiallessProp: boolean | undefined;
      hasCredentiallessAttr: boolean;
    }> = [];
    const originalSrcDescriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "src");
    expect(originalSrcDescriptor?.set).toBeTypeOf("function");

    const srcSetterSpy = vi
      .spyOn(HTMLIFrameElement.prototype, "src", "set")
      .mockImplementation(function (this: HTMLIFrameElement, value: string) {
        srcAssignments.push({
          value,
          credentiallessProp: (this as HTMLIFrameElement & { credentialless?: boolean }).credentialless,
          hasCredentiallessAttr: this.hasAttribute("credentialless"),
        });
        originalSrcDescriptor?.set?.call(this, value);
      });

    try {
      await act(async () => {
        testRoot.root.render(
          createElement(
            StrictMode,
            null,
            createElement(TextMessage, baseTextProps({ eventId: "$youtube-strict-mode", body: youtubeUrl })),
          ),
        );
      });

      await vi.waitFor(() => {
        expect(testRoot.container.querySelector("[data-timeline-url-preview='ready']")).not.toBeNull();
      });

      const playButton = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label^="Play "]');
      expect(playButton).not.toBeNull();
      await act(async () => {
        playButton?.click();
      });

      // React StrictMode double-invokes the mount effect (setup -> cleanup -> setup).
      expect(srcAssignments.length).toBeGreaterThanOrEqual(2);
      for (const assignment of srcAssignments) {
        expect(assignment).toEqual({
          value: expectedSrc,
          credentiallessProp: true,
          hasCredentiallessAttr: true,
        });
      }

      const iframe = testRoot.container.querySelector<HTMLIFrameElement>("iframe");
      expect(iframe?.src).toBe(expectedSrc);
      expect(iframe?.hasAttribute("allowfullscreen")).toBe(false);
    } finally {
      srcSetterSpy.mockRestore();
    }
  });

  it("renders a Vimeo click-to-load embed even without a thumbnail, and resets player when URL changes", async () => {
    const vimeoUrl = "https://vimeo.com/76979871/abcdef12";
    const vimeoEmbed = "https://player.vimeo.com/video/76979871?h=abcdef12&autoplay=1&dnt=1";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: vimeoUrl,
      title: "Vimeo Film",
      description: null,
      image_url: null,
      site_name: "Vimeo",
      author_name: "Director",
      embed_url: vimeoEmbed,
    });

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, baseTextProps({ eventId: "$vimeo-1", body: vimeoUrl })),
      );
    });
    await vi.waitFor(() => {
      expect(testRoot.container.querySelector("[data-timeline-url-preview='ready']")).not.toBeNull();
    });

    const playButton = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label="Play Vimeo Film"]');
    expect(playButton).not.toBeNull();
    await act(async () => {
      playButton?.click();
    });
    expect(testRoot.container.querySelector<HTMLIFrameElement>("iframe")?.src).toBe(vimeoEmbed);

    // Changing the URL to a different video resets the open player state.
    const nextUrl = "https://youtu.be/UMUG-XcBkes";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: "https://www.youtube.com/watch?v=UMUG-XcBkes",
      title: "Next Video",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: null,
      embed_url: "https://www.youtube-nocookie.com/embed/UMUG-XcBkes?autoplay=1&rel=0&modestbranding=1",
    });
    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, baseTextProps({ eventId: "$vimeo-1", body: nextUrl })),
      );
    });
    await vi.waitFor(() => {
      expect(testRoot.container.textContent).toContain("Next Video");
    });
    expect(testRoot.container.querySelector("iframe")).toBeNull();
  });

  it("fails closed without a client-side fallback when backend returns embed_url: null", async () => {
    const youtubeUrl = "https://youtu.be/marQriyYulo";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: "https://www.youtube.com/watch?v=marQriyYulo",
      title: "Embedding Disabled Video",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: null,
      embed_url: null,
    });

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, baseTextProps({ eventId: "$yt-no-embed", body: youtubeUrl })),
      );
    });
    await vi.waitFor(() => {
      expect(testRoot.container.querySelector("[data-timeline-url-preview='ready']")).not.toBeNull();
    });

    expect(testRoot.container.querySelector('button[aria-label^="Play "]')).toBeNull();
    const openBtn = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label^="Open "]');
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn?.click();
    });
    expect(testRoot.container.querySelector("iframe")).toBeNull();
    // Opens canonical preview.url instead of short youtu.be URL
    expect(mockOpenExternal).toHaveBeenCalledExactlyOnceWith("https://www.youtube.com/watch?v=marQriyYulo");
  });

  it("renders X text-first cards without duplicate author and TikTok cards in 16:9 with blurred letterbox backdrop", async () => {
    const xUrl = "https://twitter.com/alice/status/1234567890";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: "https://x.com/alice/status/1234567890",
      title: null,
      description: "First line\nSecond line",
      image_url: null,
      site_name: "X",
      author_name: "Alice",
      embed_url: null,
    });

    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$x-post", body: xUrl })));
    });
    await vi.waitFor(() => {
      expect(testRoot.container.querySelector("[data-timeline-url-preview='ready']")).not.toBeNull();
    });
    const xCard = testRoot.container.querySelector("[data-timeline-url-preview='ready']");
    expect(testRoot.container.textContent).toContain("First line\nSecond line");
    // Author appears once as the clickable heading, with no separate host external-link button.
    expect(testRoot.container.textContent?.match(/Alice/g)?.length).toBe(1);
    expect(xCard?.textContent).not.toContain("x.com");
    const xButtons = [...(xCard?.querySelectorAll("button") ?? [])];
    expect(xButtons).toHaveLength(1);
    expect(xButtons[0]?.textContent?.trim()).toBe("Alice");
    await act(async () => {
      xButtons[0]?.click();
    });
    expect(mockOpenExternal).toHaveBeenCalledExactlyOnceWith("https://x.com/alice/status/1234567890");

    const tiktokUrl = "https://www.tiktok.com/@creator/video/7123456789012345678";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: tiktokUrl,
      title: "Vertical Video",
      description: null,
      image_url: DATA_WEBP,
      site_name: "TikTok",
      author_name: "Creator",
      embed_url: null,
    });
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$tt-post", body: tiktokUrl })));
    });
    await vi.waitFor(() => {
      expect(testRoot.container.textContent).toContain("Vertical Video");
    });
    const tiktokCard = testRoot.container.querySelector("[data-timeline-url-preview='ready']");
    expect(tiktokCard?.textContent).not.toContain("tiktok.com");
    expect(tiktokCard?.querySelectorAll("button")).toHaveLength(2);
    const backdrop = testRoot.container.querySelector<HTMLImageElement>('img[data-letterbox-backdrop="true"]');
    const foreground = testRoot.container.querySelector<HTMLImageElement>('img:not([aria-hidden="true"])');
    expect(backdrop).not.toBeNull();
    expect(backdrop?.className).toContain("blur-2xl");
    expect(backdrop?.className).toContain("scale-125");
    expect(backdrop?.className).toContain("object-cover");
    expect(foreground?.className).toContain("object-contain");
    expect(foreground?.closest(".aspect-video")).not.toBeNull();
  });

  it("renders Spotify and SoundCloud cards with 16:9 blurred-letterbox posters and click-to-load sandboxed players", async () => {
    const spotifyUrl = "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT";
    const spotifyEmbed = "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: spotifyUrl,
      title: "Never Gonna Give You Up",
      description: null,
      image_url: DATA_WEBP,
      site_name: "Spotify",
      author_name: "Rick Astley",
      embed_url: spotifyEmbed,
    });

    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sp-embed", body: spotifyUrl })));
    });
    await vi.waitFor(() => {
      expect(testRoot.container.textContent).toContain("Never Gonna Give You Up");
    });

    // Before click: 16:9 poster with blurred ambient backdrop and foreground object-contain art, no iframe yet.
    expect(testRoot.container.querySelector("iframe")).toBeNull();
    const spBackdrop = testRoot.container.querySelector<HTMLImageElement>('img[data-letterbox-backdrop="true"]');
    const spForeground = testRoot.container.querySelector<HTMLImageElement>('img:not([aria-hidden="true"])');
    expect(spBackdrop?.className).toContain("blur-2xl");
    expect(spForeground?.className).toContain("object-contain");
    expect(spForeground?.closest(".aspect-video")).not.toBeNull();

    const spPlay = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label="Play Never Gonna Give You Up"]');
    expect(spPlay).not.toBeNull();
    await act(async () => {
      spPlay?.click();
    });
    const spIframe = testRoot.container.querySelector<HTMLIFrameElement>("iframe");
    expect(spIframe?.src).toBe(spotifyEmbed);
    expect(spIframe?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(spIframe?.getAttribute("allow")).toBe("autoplay; picture-in-picture");
    expect(spIframe?.hasAttribute("allowfullscreen")).toBe(false);
    expect(spIframe?.hasAttribute("credentialless")).toBe(true);

    const scUrl = "https://soundcloud.com/forss/flickermood";
    const scEmbed =
      "https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F293&auto_play=true&visual=true&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: scUrl,
      title: "Flickermood",
      description: null,
      image_url: DATA_WEBP,
      site_name: "SoundCloud",
      author_name: "Forss",
      embed_url: scEmbed,
    });

    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sc-embed", body: scUrl })));
    });
    await vi.waitFor(() => {
      expect(testRoot.container.textContent).toContain("Flickermood");
    });

    expect(testRoot.container.querySelector("iframe")).toBeNull();
    const scBackdrop = testRoot.container.querySelector<HTMLImageElement>('img[data-letterbox-backdrop="true"]');
    expect(scBackdrop?.className).toContain("blur-2xl");
    const scPlay = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label="Play Flickermood"]');
    expect(scPlay).not.toBeNull();
    await act(async () => {
      scPlay?.click();
    });
    const scIframe = testRoot.container.querySelector<HTMLIFrameElement>("iframe");
    expect(scIframe?.src).toBe(scEmbed);
    expect(scIframe?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    expect(scIframe?.hasAttribute("credentialless")).toBe(true);
  });

  it("never fetches previews for <mx-reply>, hidden body-only URLs, code blocks, spoilers, or zero-width anchors", async () => {
    const blockedCases = [
      {
        eventId: "$reply-quote",
        body: "> <@bob:example> https://youtu.be/marQriyYulo\n\nSounds good!",
        formattedBody: '<mx-reply><blockquote><a href="https://youtu.be/marQriyYulo">quoted</a></blockquote></mx-reply><p>Sounds good!</p>',
        format: "org.matrix.custom.html",
      },
      {
        eventId: "$hidden-body",
        body: "https://youtu.be/marQriyYulo",
        formattedBody: "<p>Visible text only</p>",
        format: "org.matrix.custom.html",
      },
      {
        eventId: "$code-block",
        body: "https://youtu.be/marQriyYulo",
        formattedBody: '<pre><code><a href="https://youtu.be/marQriyYulo">https://youtu.be/marQriyYulo</a></code></pre>',
        format: "org.matrix.custom.html",
      },
      {
        eventId: "$spoiler-link",
        body: "spoiler",
        formattedBody: '<p><span data-mx-spoiler><a href="https://youtu.be/marQriyYulo">secret</a></span></p>',
        format: "org.matrix.custom.html",
      },
      {
        eventId: "$spoiler-inside-anchor",
        body: "spoiler",
        formattedBody: '<p><a href="https://youtu.be/marQriyYulo"><span data-mx-spoiler>hidden</span></a></p>',
        format: "org.matrix.custom.html",
      },
      {
        eventId: "$code-inside-anchor",
        body: "code",
        formattedBody: '<p><a href="https://youtu.be/marQriyYulo"><code>https://youtu.be/marQriyYulo</code></a></p>',
        format: "org.matrix.custom.html",
      },
      {
        eventId: "$zero-width-anchor",
        body: "hello",
        formattedBody: '<p>hello <a href="https://youtu.be/marQriyYulo">\u200B</a></p>',
        format: "org.matrix.custom.html",
      },
      {
        eventId: "$soft-hyphen-anchor",
        body: "hello",
        formattedBody: '<p>hello <a href="https://vimeo.com/76979871/abcdef12">\u00AD\u2063\u2800</a></p>',
        format: "org.matrix.custom.html",
      },
      {
        eventId: "$unsupported-host",
        body: "read https://example.org/article",
        formattedBody: null,
        format: null,
      },
    ];

    for (const testCase of blockedCases) {
      await act(async () => {
        testRoot.root.render(createElement(TextMessage, baseTextProps(testCase)));
      });
    }
    expect(mockFetchUrlPreview).not.toHaveBeenCalled();
  });

  it("renders an OEmbed preview when mixed with plain text or preceded by matrix.to/unsupported links", async () => {
    const youtubeUrl = "https://youtu.be/UMUG-XcBkes";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: "https://www.youtube.com/watch?v=UMUG-XcBkes",
      title: "A mixed-message video",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: null,
      embed_url: null,
    });

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, baseTextProps({
          eventId: "$youtube-mixed-text",
          body: "Check https://example.org and also " + youtubeUrl + " — especially the ending.",
        })),
      );
    });

    await vi.waitFor(() => {
      expect(testRoot.container.querySelector("[data-timeline-url-preview='ready']")).not.toBeNull();
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledExactlyOnceWith(youtubeUrl);
  });

  it("renders an OEmbed preview for a formatted link omitted from the plain fallback", async () => {
    const youtubeUrl = "https://youtu.be/UMUG-XcBkes";
    mockFetchUrlPreview.mockResolvedValueOnce({
      url: "https://www.youtube.com/watch?v=UMUG-XcBkes",
      title: "A formatted-link video",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: null,
      embed_url: null,
    });

    await act(async () => {
      testRoot.root.render(
        createElement(TextMessage, baseTextProps({
          eventId: "$youtube-formatted-link",
          body: "This is worth watching.",
          formattedBody: '<p>This is <a href="' + youtubeUrl + '">worth watching</a>.</p>',
          format: "org.matrix.custom.html",
        })),
      );
    });

    await vi.waitFor(() => {
      expect(testRoot.container.querySelector("[data-timeline-url-preview='ready']")).not.toBeNull();
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledWith(youtubeUrl);
  });

  it("does not cache rejected fetches and expires negative null cache after 30s", async () => {
    vi.useFakeTimers();
    const spotifyUrl = "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT";
    mockFetchUrlPreview
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        url: spotifyUrl,
        title: "Recovered Track",
        description: null,
        image_url: DATA_WEBP,
        site_name: "Spotify",
        author_name: null,
        embed_url: null,
      });

    // 1. Rejection is NOT cached
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sp-1", body: spotifyUrl })));
      await Promise.resolve();
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(1);

    // 2. Remount immediately retries and caches null for 30s
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sp-2", body: "plain" })));
    });
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sp-3", body: spotifyUrl })));
      await Promise.resolve();
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(2);

    // Within 30s -> cached null
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sp-4", body: "plain" })));
    });
    vi.advanceTimersByTime(15_000);
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sp-5", body: spotifyUrl })));
      await Promise.resolve();
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(2);

    // Past 30s -> negative cache expired, retries and loads preview
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sp-6", body: "plain" })));
    });
    vi.advanceTimersByTime(20_000);
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$sp-7", body: spotifyUrl })));
      await Promise.resolve();
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(3);
    expect(testRoot.container.textContent).toContain("Recovered Track");
  });

  it("clears the renderer link preview cache when clearAccountRendererState runs on logout", async () => {
    const vimeoUrl = "https://vimeo.com/76979871";
    mockFetchUrlPreview
      .mockResolvedValueOnce({
        url: vimeoUrl,
        title: "Account A Video",
        description: null,
        image_url: null,
        site_name: "Vimeo",
        author_name: null,
        embed_url: null,
      })
      .mockResolvedValueOnce({
        url: vimeoUrl,
        title: "Account B Video",
        description: null,
        image_url: null,
        site_name: "Vimeo",
        author_name: null,
        embed_url: null,
      });

    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$logout-1", body: vimeoUrl })));
    });
    await vi.waitFor(() => {
      expect(testRoot.container.textContent).toContain("Account A Video");
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(1);

    clearAccountRendererState(["client-1"], false);

    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ clientId: "client-2", eventId: "$logout-2", body: vimeoUrl })));
    });
    await vi.waitFor(() => {
      expect(testRoot.container.textContent).toContain("Account B Video");
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(2);
  });

  it("rejects non-WebP and oversized WebP data URLs in preview thumbnails", async () => {
    const oversizedWebp = `data:image/webp;base64,${"A".repeat(262_149)}`;
    const rejectedImages = [
      DATA_JPEG,
      "data:image/png;base64,iVBORw0KGgo=",
      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
      oversizedWebp,
    ];

    for (let i = 0; i < rejectedImages.length; i += 1) {
      const videoId = `imgRej0000${i}`;
      const url = `https://youtu.be/${videoId}`;
      mockFetchUrlPreview.mockResolvedValueOnce({
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: `Card ${i}`,
        description: null,
        image_url: rejectedImages[i]!,
        site_name: "YouTube",
        author_name: null,
        embed_url: null,
      });

      await act(async () => {
        testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: `$img-rej-${i}`, body: url })));
      });
      await vi.waitFor(() => {
        expect(testRoot.container.textContent).toContain(`Card ${i}`);
      });
      expect(testRoot.container.querySelector("img"), rejectedImages[i]!.slice(0, 40)).toBeNull();
    }
  });

  it("deduplicates canonical cache-buster variants per account while isolating distinct accounts", async () => {
    mockFetchUrlPreview
      .mockResolvedValueOnce({
        url: "https://www.youtube.com/watch?v=marQriyYulo",
        title: "Account 1 Canonical Video",
        description: null,
        image_url: DATA_WEBP,
        site_name: "YouTube",
        author_name: null,
        embed_url: null,
      })
      .mockResolvedValueOnce({
        url: "https://www.youtube.com/watch?v=marQriyYulo",
        title: "Account 2 Canonical Video",
        description: null,
        image_url: DATA_WEBP,
        site_name: "YouTube",
        author_name: null,
        embed_url: null,
      });

    await act(async () => {
      testRoot.root.render(
        createElement(
          TextMessage,
          baseTextProps({
            clientId: "acct-1",
            eventId: "$canon-1",
            body: "https://youtu.be/marQriyYulo?t=1m30s&si=tracker1#frag1",
          }),
        ),
      );
    });
    await vi.waitFor(() => {
      expect(testRoot.container.textContent).toContain("Account 1 Canonical Video");
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(1);

    // Same account with a tracking-param / host / fragment variant hits the canonical cache.
    await act(async () => {
      testRoot.root.render(
        createElement(
          TextMessage,
          baseTextProps({
            clientId: "acct-1",
            eventId: "$canon-2",
            body: "https://www.youtube.com/watch?v=marQriyYulo&start=90&utm_source=chat#frag2",
          }),
        ),
      );
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(1);
    expect(testRoot.container.textContent).toContain("Account 1 Canonical Video");

    // Different account (clientId) does NOT share the cache entry.
    await act(async () => {
      testRoot.root.render(
        createElement(
          TextMessage,
          baseTextProps({
            clientId: "acct-2",
            eventId: "$canon-3",
            body: "https://youtu.be/marQriyYulo?t=90",
          }),
        ),
      );
    });
    await vi.waitFor(() => {
      expect(testRoot.container.textContent).toContain("Account 2 Canonical Video");
    });
    expect(mockFetchUrlPreview).toHaveBeenCalledTimes(2);
  });

  it("triggers debounced third-party storage cleanup after the last embedded player unmounts, cancelled if another opens", async () => {
    vi.useFakeTimers();
    const ytUrl = "https://youtu.be/marQriyYulo";
    const ytEmbed = "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1";
    mockFetchUrlPreview.mockResolvedValue({
      url: "https://www.youtube.com/watch?v=marQriyYulo",
      title: "Idle Cleanup Video",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: null,
      embed_url: ytEmbed,
    });

    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$idle-1", body: ytUrl })));
      await Promise.resolve();
    });

    const playBtn1 = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label="Play Idle Cleanup Video"]');
    expect(playBtn1).not.toBeNull();
    await act(async () => {
      playBtn1?.click();
    });
    expect(testRoot.container.querySelector("iframe")).not.toBeNull();

    // Unmount the player -> starts idle debounce timer, does not clear immediately.
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$idle-plain", body: "plain" })));
    });
    vi.advanceTimersByTime(EMBED_IDLE_CLEANUP_DELAY_MS - 1_000);
    expect(mockClearEmbedSession).not.toHaveBeenCalled();

    // Opening another embed before the timer fires cancels the pending cleanup.
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$idle-2", body: ytUrl })));
      await Promise.resolve();
    });
    const playBtn2 = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label="Play Idle Cleanup Video"]');
    await act(async () => {
      playBtn2?.click();
    });
    vi.advanceTimersByTime(EMBED_IDLE_CLEANUP_DELAY_MS + 5_000);
    expect(mockClearEmbedSession).not.toHaveBeenCalled();

    // Unmount again and stay idle past the debounce delay -> triggers main-process third-party storage purge.
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$idle-plain-2", body: "plain" })));
    });
    vi.advanceTimersByTime(EMBED_IDLE_CLEANUP_DELAY_MS);
    expect(mockClearEmbedSession).toHaveBeenCalledExactlyOnceWith({ clearPreviewCache: false });
  });

  it("triggers immediate post-unmount embed cleanup when cache/workspace was cleared while the player was mounted", async () => {
    vi.useFakeTimers();
    const ytUrl = "https://youtu.be/marQriyYulo";
    const ytEmbed = "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1";
    mockFetchUrlPreview.mockResolvedValue({
      url: "https://www.youtube.com/watch?v=marQriyYulo",
      title: "Account Switch Video",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: null,
      embed_url: ytEmbed,
    });

    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$switch-1", body: ytUrl })));
      await Promise.resolve();
    });

    const playBtn = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label="Play Account Switch Video"]');
    await act(async () => {
      playBtn?.click();
    });
    expect(testRoot.container.querySelector("iframe")).not.toBeNull();

    // Simulate account switch / workspace reset clearing preview cache before React unmounts the old iframe.
    clearTextMessageLinkPreviewCache();
    expect(mockClearEmbedSession).not.toHaveBeenCalled();

    // Unmount the old account's active player -> immediately purges third-party storage without waiting 20s.
    await act(async () => {
      testRoot.root.render(createElement(TextMessage, baseTextProps({ eventId: "$switch-plain", body: "plain" })));
    });
    expect(mockClearEmbedSession).toHaveBeenCalledExactlyOnceWith({ clearPreviewCache: false });

    // No duplicate deferred timer fires after 20s.
    vi.advanceTimersByTime(EMBED_IDLE_CLEANUP_DELAY_MS + 5_000);
    expect(mockClearEmbedSession).toHaveBeenCalledTimes(1);
  });

  it("does not spuriously trigger embed idle cleanup under React StrictMode double-mount while player stays mounted", async () => {
    vi.useFakeTimers();
    const ytUrl = "https://youtu.be/marQriyYulo";
    const ytEmbed = "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1";
    mockFetchUrlPreview.mockResolvedValue({
      url: "https://www.youtube.com/watch?v=marQriyYulo",
      title: "StrictMode Embed",
      description: null,
      image_url: DATA_WEBP,
      site_name: "YouTube",
      author_name: null,
      embed_url: ytEmbed,
    });

    await act(async () => {
      testRoot.root.render(
        createElement(
          StrictMode,
          null,
          createElement(TextMessage, baseTextProps({ eventId: "$strict-idle-1", body: ytUrl })),
        ),
      );
      await Promise.resolve();
    });

    const playBtn = testRoot.container.querySelector<HTMLButtonElement>('button[aria-label="Play StrictMode Embed"]');
    expect(playBtn).not.toBeNull();
    await act(async () => {
      playBtn?.click();
    });
    expect(testRoot.container.querySelector("iframe")).not.toBeNull();

    // Advance well past the idle cleanup window while the StrictMode-mounted embed stays open.
    vi.advanceTimersByTime(EMBED_IDLE_CLEANUP_DELAY_MS + 10_000);
    expect(mockClearEmbedSession).not.toHaveBeenCalled();
  });
});
