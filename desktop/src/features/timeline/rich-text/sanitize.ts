import DOMPurify from "dompurify";
import { isCustomEmojiImageElement } from "./custom-emoji-html";

const ALLOWED_TAGS = [
  "b", "i", "em", "strong", "a", "p", "br", "ul", "ol", "li",
  "code", "pre", "blockquote", "span", "del", "h1", "h2", "h3",
  "h4", "h5", "h6", "hr", "img", "sup", "sub", "table", "thead",
  "tbody", "tr", "th", "td", "mx-reply",
];

const ALLOWED_ATTR = [
  "href", "src", "alt", "title", "data-mx-emoticon",
  "data-mx-color", "data-mx-bg-color",
  "data-mx-spoiler", "height", "colspan", "rowspan",
];

const SANITIZED_HTML_CACHE_MAX = 500;
const sanitizedHtmlCache = new Map<string, string>();

function allowedCodeClasses(node: Element, value: string): string {
  return node.localName === "code"
    ? value.split(/\s+/).filter((token) => /^language-[a-z0-9_+-]+$/i.test(token)).join(" ")
    : "";
}

if (DOMPurify.isSupported) {
  DOMPurify.addHook("uponSanitizeAttribute", (node, attribute) => {
    if (attribute.attrName !== "class") return;
    attribute.attrValue = allowedCodeClasses(node, attribute.attrValue);
    attribute.keepAttr = Boolean(attribute.attrValue);
  });
}

function imageFallbackText(image: HTMLImageElement): string {
  const label = image.getAttribute("alt")?.trim() || image.getAttribute("title")?.trim();
  return label ? `[img: ${label}]` : "[img]";
}

function restrictRichTextElements(html: string): string {
  if ((!html.includes("<img") && !html.includes(" class=")) || typeof document === "undefined") return html;

  const template = document.createElement("template");
  template.innerHTML = html;

  // Check surviving nodes after the parser unwraps unsupported containers.
  for (const node of template.content.querySelectorAll("[class]")) {
    const classes = allowedCodeClasses(node, node.className);
    if (classes) node.setAttribute("class", classes);
    else node.removeAttribute("class");
  }

  for (const image of Array.from(template.content.querySelectorAll<HTMLImageElement>("img"))) {
    if (isCustomEmojiImageElement(image, { requireMxc: true, requireShortcode: true })) continue;

    image.replaceWith(document.createTextNode(imageFallbackText(image)));
  }

  return template.innerHTML;
}

export function sanitizeHtmlCached(cacheKey: string, html: string): string {
  const existing = sanitizedHtmlCache.get(cacheKey);
  if (existing !== undefined) return existing;

  const clean = restrictRichTextElements(DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ADD_ATTR: (attributeName, tagName) => (attributeName === "data-linkified" && tagName === "a")
      || (attributeName === "class" && tagName === "code"),
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: /^(?:(?:https?|ftp|mailto|tel|callto|sms|cid|xmpp|matrix):|mxc:|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  }));

  sanitizedHtmlCache.set(cacheKey, clean);
  if (sanitizedHtmlCache.size > SANITIZED_HTML_CACHE_MAX) {
    const oldest = sanitizedHtmlCache.keys().next().value;
    if (oldest) sanitizedHtmlCache.delete(oldest);
  }

  return clean;
}
