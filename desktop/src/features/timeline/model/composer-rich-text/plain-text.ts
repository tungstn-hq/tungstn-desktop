export interface PlainTextReplacement {
    start: number;
    end: number;
    value: string;
}

export function applyPlainTextReplacements(
    input: string,
    replacements: readonly PlainTextReplacement[],
): string {
    if (replacements.length === 0) return input;

    let cursor = 0;
    let output = "";
    for (const replacement of [...replacements].sort((left, right) => left.start - right.start)) {
        if (replacement.start < cursor) continue;
        output += input.slice(cursor, replacement.start);
        output += replacement.value;
        cursor = replacement.end;
    }
    output += input.slice(cursor);
    return output;
}
