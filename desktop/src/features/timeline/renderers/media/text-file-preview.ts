export const TEXT_FILE_DOWNLOAD_LIMIT = 1024 * 1024;
export const TEXT_FILE_PREVIEW_LIMIT = 64 * 1024;

const EXTENSION_LANGUAGES: Readonly<Record<string, string>> = {
    txt: "plaintext", log: "plaintext", csv: "plaintext", tsv: "plaintext",
    json: "json", jsonl: "json", ndjson: "json", ipynb: "json",
    yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini", cfg: "ini", conf: "ini", properties: "ini",
    md: "markdown", markdown: "markdown", mdx: "markdown",
    js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
    ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
    html: "xml", htm: "xml", xml: "xml", svg: "xml", css: "css", scss: "css",
    py: "python", pyw: "python", rs: "rust", go: "go", java: "java",
    c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", cs: "csharp",
    kt: "kotlin", kts: "kotlin", swift: "swift", rb: "ruby", php: "php", sql: "sql",
    sh: "bash", bash: "bash", zsh: "bash", fish: "shell", ps1: "powershell",
    diff: "diff", patch: "diff", env: "bash", gitignore: "plaintext", gitattributes: "plaintext",
};

const MIME_LANGUAGES: Readonly<Record<string, string>> = {
    "application/json": "json", "application/ld+json": "json", "application/x-ndjson": "json",
    "application/xml": "xml", "text/xml": "xml", "text/html": "xml",
    "application/yaml": "yaml", "application/x-yaml": "yaml", "text/yaml": "yaml", "text/x-yaml": "yaml",
    "application/toml": "ini", "text/toml": "ini",
    "application/javascript": "javascript", "text/javascript": "javascript",
    "application/typescript": "typescript", "text/typescript": "typescript",
    "text/css": "css", "text/markdown": "markdown", "text/x-python": "python",
    "application/sql": "sql", "application/x-sh": "bash",
};

export function textFileLanguage(filename: string, mimeType?: string | null): string | null {
    const name = filename.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    if (name === "dockerfile" || name.startsWith("dockerfile.")) return "dockerfile";
    if (name === "makefile" || name === "gnumakefile") return "makefile";
    if (name === ".env" || name.startsWith(".env.")) return "bash";
    if (/^(readme|license|licence|notice|changelog)$/.test(name)) return "plaintext";
    const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
    if (Object.hasOwn(EXTENSION_LANGUAGES, extension)) return EXTENSION_LANGUAGES[extension] ?? null;
    const mime = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (Object.hasOwn(MIME_LANGUAGES, mime)) return MIME_LANGUAGES[mime] ?? null;
    if (mime.endsWith("+json")) return "json";
    if (mime.endsWith("+xml")) return "xml";
    return mime.startsWith("text/") ? "plaintext" : null;
}

export interface TextFilePreview {
    text: string;
    truncated: boolean;
}

export function decodeTextFilePreview(buffer: ArrayBuffer): TextFilePreview | null {
    if (buffer.byteLength > TEXT_FILE_DOWNLOAD_LIMIT) return null;
    const bytes = new Uint8Array(buffer);
    let encoding = "utf-8";
    if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
    const truncated = bytes.byteLength > TEXT_FILE_PREVIEW_LIMIT;
    try {
        const text = new TextDecoder(encoding, { fatal: true }).decode(
            bytes.subarray(0, TEXT_FILE_PREVIEW_LIMIT),
            { stream: truncated },
        );
        // A text extension or MIME type can be wrong. Keep binary content in
        // the normal attachment card, even when it is named like a text file.
        if (/[\u0000-\u0008\u000b\u000e-\u001a\u001c-\u001f\u007f]/.test(text)) return null;
        return { text, truncated };
    } catch {
        return null;
    }
}
