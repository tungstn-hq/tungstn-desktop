const EMOJI_PATTERN = /:([A-Za-z0-9_+\-]+):|\n/g;
const CARET_SENTINEL = "\u200B";

function createEmojiElement(document: Document, shortcode: string, url: string): HTMLSpanElement {
    const span = document.createElement("span");
    span.className = "composer-emoji-node inline-flex size-4 items-center justify-center align-middle leading-none";
    span.contentEditable = "false";
    span.dataset.shortcode = shortcode;

    const img = document.createElement("img");
    img.src = url;
    img.alt = `:${shortcode}:`;
    img.setAttribute("data-mx-emoticon", "true");
    img.className = "composer-emoji-image block max-h-4 max-w-4 object-contain";
    img.draggable = false;
    span.appendChild(img);

    return span;
}

function createMentionElement(document: Document, userId: string, label: string): HTMLSpanElement {
    const span = document.createElement("span");
    span.className = "composer-mention-node";
    span.contentEditable = "false";
    span.dataset.userId = userId;
    span.textContent = label.startsWith("@") ? label : `@${label}`;
    return span;
}

function isBoundaryBefore(char: string | undefined): boolean {
    return !char || /\s|[([{"'`>]/.test(char);
}

function isBoundaryAfter(char: string | undefined): boolean {
    return !char || /\s|[)\]}<'".,!?;:]/.test(char);
}

function findNextMentionMatch(
    text: string,
    start: number,
    mentionLabelMap: ReadonlyMap<string, string>,
): { start: number; end: number; userId: string; label: string } | null {
    let bestMatch: { start: number; end: number; userId: string; label: string } | null = null;

    for (const [userId, label] of mentionLabelMap.entries()) {
        const matchStart = text.indexOf(userId, start);
        if (matchStart < 0) continue;

        const matchEnd = matchStart + userId.length;
        if (!isBoundaryBefore(text[matchStart - 1]) || !isBoundaryAfter(text[matchEnd])) continue;

        if (!bestMatch || matchStart < bestMatch.start || (matchStart === bestMatch.start && userId.length > bestMatch.userId.length)) {
            bestMatch = { start: matchStart, end: matchEnd, userId, label };
        }
    }

    return bestMatch;
}

export function buildEditorFragment(
    document: Document,
    text: string,
    roomEmoticonMap: ReadonlyMap<string, string>,
    mentionLabelMap: ReadonlyMap<string, string>,
): DocumentFragment {
    const fragment = document.createDocumentFragment();
    let cursor = 0;

    while (cursor < text.length) {
        const emojiPattern = new RegExp(EMOJI_PATTERN.source, "g");
        emojiPattern.lastIndex = cursor;
        const emojiMatch = emojiPattern.exec(text);
        const mentionMatch = findNextMentionMatch(text, cursor, mentionLabelMap);

        let nextIndex = text.length;
        let nextKind: "emoji" | "mention" | null = null;

        if (emojiMatch && (emojiMatch.index ?? text.length) < nextIndex) {
            nextIndex = emojiMatch.index ?? text.length;
            nextKind = "emoji";
        }

        if (mentionMatch && mentionMatch.start < nextIndex) {
            nextIndex = mentionMatch.start;
            nextKind = "mention";
        }

        if (nextIndex > cursor) {
            fragment.append(document.createTextNode(text.slice(cursor, nextIndex)));
            cursor = nextIndex;
        }

        if (nextKind === "emoji" && emojiMatch) {
            if (emojiMatch[0] === "\n") {
                fragment.append(document.createElement("br"));
            } else {
                const shortcode = emojiMatch[1] ?? "";
                const url = roomEmoticonMap.get(shortcode);
                if (url) {
                    fragment.append(createEmojiElement(document, shortcode, url));
                    fragment.append(document.createTextNode(CARET_SENTINEL));
                } else {
                    fragment.append(document.createTextNode(emojiMatch[0]));
                }
            }

            cursor = (emojiMatch.index ?? cursor) + emojiMatch[0].length;
            continue;
        }

        if (nextKind === "mention" && mentionMatch) {
            fragment.append(createMentionElement(document, mentionMatch.userId, mentionMatch.label));
            fragment.append(document.createTextNode(CARET_SENTINEL));
            cursor = mentionMatch.end;
            continue;
        }

        break;
    }

    if (cursor < text.length) {
        fragment.append(document.createTextNode(text.slice(cursor)));
    }

    if (fragment.childNodes.length === 0) {
        fragment.append(document.createElement("br"));
    }

    return fragment;
}

function getNodeTextLength(node: Node): number {
    if (node.nodeType === Node.TEXT_NODE) {
        return (node.textContent ?? "").replaceAll(CARET_SENTINEL, "").length;
    }

    if (node.nodeName === "BR") {
        return 1;
    }

    if (node instanceof HTMLElement && node.dataset.shortcode) {
        return node.dataset.shortcode.length + 2;
    }

    if (node instanceof HTMLElement && node.dataset.userId) {
        return node.dataset.userId.length;
    }

    return Array.from(node.childNodes).reduce((total, child) => total + getNodeTextLength(child), 0);
}

function getTextFromNode(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) {
        return (node.textContent ?? "").replaceAll(CARET_SENTINEL, "");
    }

    if (node.nodeName === "BR") {
        return "\n";
    }

    if (node instanceof HTMLElement && node.dataset.shortcode) {
        return `:${node.dataset.shortcode}:`;
    }

    if (node instanceof HTMLElement && node.dataset.userId) {
        return node.dataset.userId;
    }

    return Array.from(node.childNodes).map(getTextFromNode).join("");
}

export function readEditorText(root: HTMLElement): string {
    if (
        root.childNodes.length === 1
        && root.firstChild?.nodeName === "BR"
        && root.textContent === ""
    ) {
        return "";
    }

    return Array.from(root.childNodes).map(getTextFromNode).join("");
}

function getRangeBoundaryOffset(root: HTMLElement, container: Node, offset: number): number {
    const prefix = document.createRange();
    prefix.selectNodeContents(root);
    prefix.setEnd(container, offset);
    const fragment = prefix.cloneContents();
    return Array.from(fragment.childNodes).reduce((total, child) => total + getNodeTextLength(child), 0);
}

export function getSelectionOffsets(root: HTMLElement): { start: number; end: number } | null {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;

    const range = selection.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;

    return {
        start: getRangeBoundaryOffset(root, range.startContainer, range.startOffset),
        end: getRangeBoundaryOffset(root, range.endContainer, range.endOffset),
    };
}

export function getCursorOffset(root: HTMLElement): number | null {
    const selection = window.getSelection();
    if (!selection?.focusNode || !root.contains(selection.focusNode) || !root.contains(selection.anchorNode)) return null;
    return getRangeBoundaryOffset(root, selection.focusNode, selection.focusOffset);
}

export function setCursorOffset(root: HTMLElement, offset: number): void {
    setSelectionOffsets(root, offset, offset);
}

function childIndex(parent: Node, child: Node): number {
    return Array.from(parent.childNodes).indexOf(child as ChildNode);
}

type OffsetPosition = { kind: "range"; container: Node; offset: number };

function findOffsetPosition(root: HTMLElement, offset: number): OffsetPosition {
    let remaining = Math.max(0, offset);

    const findInNode = (node: Node): OffsetPosition | null => {
        if (node.nodeType === Node.TEXT_NODE) {
            const rawText = node.textContent ?? "";
            const visibleText = rawText.replaceAll(CARET_SENTINEL, "");
            const sentinelPrefix = rawText.startsWith(CARET_SENTINEL) ? 1 : 0;
            const nextOffset = Math.min(remaining, visibleText.length) + sentinelPrefix;
            return { kind: "range", container: node, offset: nextOffset };
        }

        if (node.nodeName === "BR") {
            const parent = node.parentNode!;
            return { kind: "range", container: parent, offset: childIndex(parent, node) + (remaining > 0 ? 1 : 0) };
        }

        if (node instanceof HTMLElement && (
            node.dataset.shortcode
            || node.dataset.userId
        )) {
            const index = childIndex(root, node);
            return {
                kind: "range",
                container: root,
                offset: remaining <= 0 ? index : index + 1,
            };
        }

        for (const child of Array.from(node.childNodes)) {
            const childLength = getNodeTextLength(child);
            if (remaining <= childLength) return findInNode(child);
            remaining -= childLength;
        }

        return { kind: "range", container: node, offset: node.childNodes.length };
    };

    for (const node of Array.from(root.childNodes)) {
        const length = getNodeTextLength(node);
        if (remaining <= length) {
            return findInNode(node) ?? { kind: "range", container: root, offset: root.childNodes.length };
        }
        remaining -= length;
    }

    return { kind: "range", container: root, offset: root.childNodes.length };
}

export function setSelectionOffsets(root: HTMLElement, startOffset: number, endOffset: number): void {
    const selection = window.getSelection();
    if (!selection) return;

    const range = document.createRange();
    const start = findOffsetPosition(root, startOffset);
    const end = findOffsetPosition(root, endOffset);

    range.setStart(start.container, start.offset);
    range.setEnd(end.container, end.offset);
    selection.removeAllRanges();
    selection.addRange(range);
}

export function removeEmojiTokenBeforeCursor(
    value: string,
    cursorPosition: number,
    roomEmoticonMap: ReadonlyMap<string, string>,
): { nextValue: string; nextCursor: number } | null {
    const prefix = value.slice(0, cursorPosition);
    const match = prefix.match(/:([A-Za-z0-9_+\-]+):$/);
    if (!match) return null;

    const shortcode = match[1] ?? "";
    if (!roomEmoticonMap.has(shortcode)) return null;

    const start = cursorPosition - match[0].length;
    return {
        nextValue: `${value.slice(0, start)}${value.slice(cursorPosition)}`,
        nextCursor: start,
    };
}

export function removeEmojiTokenAfterCursor(
    value: string,
    cursorPosition: number,
    roomEmoticonMap: ReadonlyMap<string, string>,
): { nextValue: string; nextCursor: number } | null {
    const suffix = value.slice(cursorPosition);
    const match = suffix.match(/^:([A-Za-z0-9_+\-]+):/);
    if (!match) return null;

    const shortcode = match[1] ?? "";
    if (!roomEmoticonMap.has(shortcode)) return null;

    return {
        nextValue: `${value.slice(0, cursorPosition)}${value.slice(cursorPosition + match[0].length)}`,
        nextCursor: cursorPosition,
    };
}

export function removeMentionTokenBeforeCursor(
    value: string,
    cursorPosition: number,
    mentionLabelMap: ReadonlyMap<string, string>,
): { nextValue: string; nextCursor: number } | null {
    const prefix = value.slice(0, cursorPosition);

    for (const userId of mentionLabelMap.keys()) {
        if (!prefix.endsWith(userId)) continue;
        const start = cursorPosition - userId.length;
        if (!isBoundaryBefore(value[start - 1]) || !isBoundaryAfter(value[cursorPosition])) continue;
        return {
            nextValue: `${value.slice(0, start)}${value.slice(cursorPosition)}`,
            nextCursor: start,
        };
    }

    return null;
}

export function removeMentionTokenAfterCursor(
    value: string,
    cursorPosition: number,
    mentionLabelMap: ReadonlyMap<string, string>,
): { nextValue: string; nextCursor: number } | null {
    const suffix = value.slice(cursorPosition);

    for (const userId of mentionLabelMap.keys()) {
        if (!suffix.startsWith(userId)) continue;
        const end = cursorPosition + userId.length;
        if (!isBoundaryBefore(value[cursorPosition - 1]) || !isBoundaryAfter(value[end])) continue;
        return {
            nextValue: `${value.slice(0, cursorPosition)}${value.slice(end)}`,
            nextCursor: cursorPosition,
        };
    }

    return null;
}
