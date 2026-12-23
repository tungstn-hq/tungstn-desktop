// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { sanitizeHtmlCached } from "./sanitize";

describe("sanitizeHtmlCached", () => {
  it("preserves only language tokens on code elements", () => {
    const markup = '<div class="rounded"><p class="rounded"><a class="rounded">a</a>'
      + '<span class="rounded">b</span><code class="language-rust rounded">c</code>'
      + '<code class="rounded">d</code></p></div>';
    const html = sanitizeHtmlCached("sanitize:test:classes", markup);
    expect(html).toBe('<p><a>a</a><span>b</span><code class="language-rust">c</code><code>d</code></p>');
  });

  it("preserves Matrix spoiler markers while blocking arbitrary data attributes", () => {
    const result = sanitizeHtmlCached(
      "sanitize:test:spoiler",
      '<span data-mx-spoiler="" data-track="nope">hidden</span>',
    );

    expect(result).toContain("data-mx-spoiler");
    expect(result).not.toContain("data-track");
  });

  it("keeps mxc custom emoji images while stripping event handlers", () => {
    const result = sanitizeHtmlCached(
      "sanitize:test:custom-emoji",
      '<img data-mx-emoticon="true" src="mxc://example.org/wave" alt=":wave:" title=":wave:" onerror="alert(1)">',
    );

    expect(result).toContain("<img");
    expect(result).toContain('src="mxc://example.org/wave"');
    expect(result).toContain("data-mx-emoticon");
    expect(result).not.toContain("onerror");
  });

  it("replaces remote inline images with inert fallback text", () => {
    const result = sanitizeHtmlCached(
      "sanitize:test:remote-image",
      'before <img src="https://tracker.example.org/pixel.gif" alt="pixel"> after',
    );

    expect(result).toBe("before [img: pixel] after");
    expect(result).not.toContain("<img");
    expect(result).not.toContain("https://tracker.example.org");
  });

  it("replaces non-custom mxc inline images with inert fallback text", () => {
    const result = sanitizeHtmlCached(
      "sanitize:test:non-custom-mxc-image",
      '<img src="mxc://example.org/diagram" alt="diagram">',
    );

    expect(result).toBe("[img: diagram]");
    expect(result).not.toContain("<img");
    expect(result).not.toContain("mxc://example.org/diagram");
  });

  it("keeps normal sanitized links", () => {
    const result = sanitizeHtmlCached(
      "sanitize:test:link",
      '<a href="https://example.org/path">Example</a>',
    );

    expect(result).toBe('<a href="https://example.org/path">Example</a>');
  });
});
