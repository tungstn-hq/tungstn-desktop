import { memo, useMemo } from "react";
import { buildComposerMessagePayload } from "../../model/composer-rich-text/payload-builder";
import { renderMessageBody, type MessageBodyRenderResult } from "./message-body-renderer";

const PREVIEW_CLASS_NAME = "rich-text pointer-events-none block h-lh truncate text-sm leading-relaxed text-muted-foreground [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:text-xs";
const BLOCK_ELEMENTS = "p, pre, blockquote, ul, ol, li, h1, h2, h3, h4, h5, h6, table, thead, tbody, tr, th, td";

function renderPreview(body: string): MessageBodyRenderResult {
  const payload = buildComposerMessagePayload(body, []);
  const rendered = renderMessageBody({
    cachePrefix: "preview",
    eventId: "",
    body: payload.body,
    formattedBody: payload.formattedBody,
    format: "org.matrix.custom.html",
    fallbackEmoticonHtml: null,
    mentionCtx: { selfUserId: null, mentionedUserIds: [], roomMention: false },
  });
  if (rendered.kind === "plain") return rendered;

  const template = document.createElement("template");
  template.innerHTML = rendered.html;

  // Keep block boundaries readable without introducing another line.
  for (const element of template.content.querySelectorAll(BLOCK_ELEMENTS)) {
    element.replaceWith(" ", ...element.childNodes, " ");
  }
  for (const element of template.content.querySelectorAll("br, hr")) {
    element.replaceWith(" ");
  }

  // Previews belong to their containing action, including links and mentions.
  for (const element of template.content.querySelectorAll("a, button")) {
    const span = document.createElement("span");
    span.className = element.tagName === "A" ? "text-primary" : element.className;
    span.append(...element.childNodes);
    element.replaceWith(span);
  }
  for (const element of template.content.querySelectorAll("[tabindex]")) {
    element.removeAttribute("tabindex");
  }
  for (const image of template.content.querySelectorAll("img")) {
    image.replaceWith(image.getAttribute("alt") ?? "");
  }

  return { kind: "rich", html: template.innerHTML.trim() };
}

/** A non-interactive, single-line excerpt using the shared Markdown and message renderer. */
export const RichTextPreview = memo(function RichTextPreview({ body }: { body: string }) {
  const rendered = useMemo(() => renderPreview(body), [body]);
  return rendered.kind === "rich"
    ? <span className={PREVIEW_CLASS_NAME} dangerouslySetInnerHTML={{ __html: rendered.html }} />
    : <span className={PREVIEW_CLASS_NAME}>{rendered.body}</span>;
});
