import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { HighlightedCode } from "../../rich-text/highlight";
import { CodeBlock } from "./code-block";

function prepareCodeBlocks(html: string): { html: string; blocks: HighlightedCode[] } {
    if (!html.includes("mx-code-block")) return { html, blocks: [] };

    const template = document.createElement("template");
    template.innerHTML = html;
    const blocks: HighlightedCode[] = [];
    for (const pre of template.content.querySelectorAll<HTMLElement>("pre.mx-code-block")) {
        const code = pre.querySelector("code");
        if (!code) continue;
        const host = document.createElement("div");
        host.dataset.codeBlockHost = String(blocks.length);
        blocks.push({ html: code.innerHTML, text: code.textContent ?? "", language: pre.dataset.codeLanguage });
        pre.replaceWith(host);
    }
    return { html: template.innerHTML, blocks };
}

export function useRichTextCodeBlocks(
    containerRef: RefObject<HTMLDivElement | null>,
    html: string,
) {
    const prepared = useMemo(() => prepareCodeBlocks(html), [html]);
    const innerHtml = useMemo(() => ({ __html: prepared.html }), [prepared]);
    const [hosts, setHosts] = useState<HTMLElement[]>([]);

    useLayoutEffect(() => {
        const nextHosts = Array.from(containerRef.current?.querySelectorAll<HTMLElement>(
            "[data-code-block-host]",
        ) ?? []);
        setHosts((current) => current.length === 0 && nextHosts.length === 0 ? current : nextHosts);
    }, [containerRef, innerHtml]);

    // The HTML object stays stable while each portal independently expands or
    // collapses. Message edits replace both the hosts and their code together.
    const codeBlocks = hosts.map((host, index) => {
        const code = prepared.blocks[index];
        return code ? createPortal(<CodeBlock code={code} />, host, String(index)) : null;
    });
    return { innerHtml, codeBlocks };
}
