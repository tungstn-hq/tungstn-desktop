import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const HIGHLIGHT_LANGUAGES = {
  bash,
  c,
  cpp,
  csharp,
  css,
  diff,
  dockerfile,
  go,
  ini,
  java,
  javascript,
  json,
  kotlin,
  makefile,
  markdown,
  php,
  plaintext,
  powershell,
  python,
  ruby,
  rust,
  shell,
  sql,
  swift,
  typescript,
  xml,
  yaml,
} as const;

for (const [name, language] of Object.entries(HIGHLIGHT_LANGUAGES)) {
  hljs.registerLanguage(name, language);
}

const ENHANCED_HTML_CACHE_MAX = 500;
const enhancedHtmlCache = new Map<string, string>();

export interface HighlightedCode {
  html: string;
  text: string;
  language?: string;
}

export function highlightCode(source: string, language?: string | null): HighlightedCode {
  const highlighted = language && hljs.getLanguage(language)
    ? hljs.highlight(source, { language, ignoreIllegals: true })
    : hljs.highlightAuto(source);
  return { html: highlighted.value, text: source, language: highlighted.language };
}

function getCodeBlockLanguage(code: HTMLElement): string | null {
  for (const className of Array.from(code.classList)) {
    if (className.startsWith("language-")) return className.slice("language-".length).toLowerCase();
    if (className.startsWith("lang-")) return className.slice("lang-".length).toLowerCase();
  }

  return null;
}

export function enhanceRichTextHtml(cacheKey: string, html: string): string {
  const existing = enhancedHtmlCache.get(cacheKey);
  if (existing !== undefined) return existing;
  if (typeof DOMParser === "undefined") return html;

  const document = new DOMParser().parseFromString(html, "text/html");
  const codeBlocks = document.querySelectorAll("pre > code");
  const spoilers = document.querySelectorAll("[data-mx-spoiler]");

  for (const spoiler of spoilers) {
    if (!(spoiler instanceof HTMLElement)) continue;
    spoiler.classList.add("mx-spoiler");
    spoiler.tabIndex = 0;
  }

  for (const codeBlock of codeBlocks) {
    if (!(codeBlock instanceof HTMLElement)) continue;

    const source = codeBlock.textContent ?? "";
    const language = getCodeBlockLanguage(codeBlock);
    const highlighted = highlightCode(source, language);

    codeBlock.innerHTML = highlighted.html;
    codeBlock.classList.add("hljs");
    if (highlighted.language) {
      codeBlock.classList.add(`language-${highlighted.language}`);
    }

    const codeContainer = codeBlock.parentElement;
    if (!codeContainer) continue;
    codeContainer.classList.add("mx-code-block");
    if (highlighted.language) {
      codeContainer.setAttribute("data-code-language", highlighted.language);
    }
  }

  const enhanced = document.body.innerHTML;
  enhancedHtmlCache.set(cacheKey, enhanced);
  if (enhancedHtmlCache.size > ENHANCED_HTML_CACHE_MAX) {
    const oldest = enhancedHtmlCache.keys().next().value;
    if (oldest) enhancedHtmlCache.delete(oldest);
  }

  return enhanced;
}
