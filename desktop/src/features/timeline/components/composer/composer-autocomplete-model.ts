export const MAX_AUTOCOMPLETE_RESULTS = 12;

export type AutocompleteKind = "emoji" | "mention" | "command";

export interface AutocompleteOption {
    kind: AutocompleteKind;
    label: string;
    slug: string;
    description?: string | null;
    meta?: string | null;
    icon?: string | null;
    native?: string | null;
}

export interface ComposerAutocompleteState {
    kind: AutocompleteKind;
    query: string;
    start: number;
    end: number;
}

export interface ScoredAutocompleteOption {
    option: AutocompleteOption;
    score: number;
    source: "custom" | "native";
    order: number;
}

function isAsciiTokenChar(char: string): boolean {
    return /^[A-Za-z0-9_+\-]$/.test(char);
}

function isTriggerBoundaryBefore(value: string, index: number, trigger: string): boolean {
    if (trigger === "/") {
        return index === 0;
    }

    const previous = value[index - 1];
    if (!previous || /\s/.test(previous)) return true;

    if (trigger === ":") {
        return !isAsciiTokenChar(previous);
    }

    if (trigger === "@") {
        return /[([{"'`>]/.test(previous);
    }

    return false;
}

export function detectAutocompleteState(value: string, cursor: number): ComposerAutocompleteState | null {
    if (cursor < 0 || cursor > value.length) return null;

    let start = -1;
    for (let index = cursor - 1; index >= 0; index -= 1) {
        const char = value[index];
        if (!char || /\s/.test(char)) break;
        if (
            (char === ":" || char === "@" || char === "/")
            && isTriggerBoundaryBefore(value, index, char)
        ) {
            start = index;
            break;
        }
    }

    if (start < 0) return null;

    const token = value.slice(start, cursor);
    if (token.length < 1) return null;

    const trigger = token[0];
    if (trigger !== ":" && trigger !== "@" && trigger !== "/") return null;
    if (token.length === 1 && trigger !== "/") {
        return { kind: trigger === ":" ? "emoji" : "mention", query: "", start, end: cursor };
    }

    const query = token.slice(1);
    if (/\s/.test(query)) return null;
    if ((trigger === ":" || trigger === "@") && /[:@/]/.test(query)) return null;

    return {
        kind: trigger === ":" ? "emoji" : trigger === "@" ? "mention" : "command",
        query,
        start,
        end: cursor,
    };
}

function normalizeMatchText(value: string): string {
    return value.toLowerCase().replace(/[\s_-]+/g, "_");
}

export function scoreMatch(label: string, query: string): number {
    if (!query) return 0;
    const normalizedLabel = normalizeMatchText(label);
    const normalizedQuery = normalizeMatchText(query);
    if (normalizedLabel === normalizedQuery) return 0;
    if (normalizedLabel.startsWith(normalizedQuery)) return 1;
    const includesIndex = normalizedLabel.indexOf(normalizedQuery);
    if (includesIndex >= 0) return 10 + includesIndex;
    return 1000;
}

export function bestScore(labels: string[], query: string): number {
    const scores = labels
        .filter((label) => label.trim().length > 0)
        .map((label) => scoreMatch(label, query));
    return scores.length > 0 ? Math.min(...scores) : 1000;
}

export function optionKey(option: AutocompleteOption): string {
    return `${option.kind}:${option.slug}`;
}
