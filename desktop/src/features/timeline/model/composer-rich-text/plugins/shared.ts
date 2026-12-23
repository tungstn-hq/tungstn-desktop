import type StateInline from "markdown-it/lib/rules_inline/state_inline.mjs";
import type { ComposerMarkdownItEnv, ComposerRichTextContext } from "../types";

export function getComposerContext(env: unknown): ComposerRichTextContext | null {
    return (env as Partial<ComposerMarkdownItEnv>).composerContext ?? null;
}

export function isInsideLink(state: StateInline): boolean {
    return ((state as StateInline & { linkLevel?: number }).linkLevel ?? 0) > 0;
}

export function isBoundaryBefore(char: string | undefined): boolean {
    return !char || /\s|[([{"'`>]/.test(char);
}

export function isBoundaryAfter(char: string | undefined): boolean {
    return !char || /\s|[)\]}<'".,!?;:]/.test(char);
}

export function charAt(value: string, index: number): string | undefined {
    if (index < 0 || index >= value.length) return undefined;
    return value[index];
}
