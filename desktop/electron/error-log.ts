const MAX_LOG_MESSAGE_LENGTH = 200;
const MAX_INSPECT_LENGTH = 2048;
const KNOWN_SUBPROCESS_PATTERN = /\b(ditto|plutil|codesign|tungstn-system-helper\.exe|reg\.exe)\b/i;
const SAFE_NAME_PATTERN = /^[A-Za-z0-9_$-]{1,64}$/;
const SAFE_CODE_PATTERN = /^-?[A-Za-z0-9_.-]{1,64}$/;
const SAFE_SYSCALL_PATTERN = /^[A-Za-z0-9_.-]{1,32}$/;
const URL_PATTERN = /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s'"`)\]}<>]+/gi;
const SINGLE_QUOTED_PATH_PATTERN = /'(?:\/|~[A-Za-z0-9._-]{0,32}\/|[A-Za-z]:\\|\\\\)[^']*'/g;
const DOUBLE_QUOTED_PATH_PATTERN = /"(?:\/|~[A-Za-z0-9._-]{0,32}\/|[A-Za-z]:\\|\\\\)[^"]*"/g;
const BACKTICK_QUOTED_PATH_PATTERN = /`(?:\/|~[A-Za-z0-9._-]{0,32}\/|[A-Za-z]:\\|\\\\)[^`]*`/g;
const BRACKET_PATH_PATTERN = /\[(?:\/|~[A-Za-z0-9._-]{0,32}\/|[A-Za-z]:\\|\\\\)[^\]]*\]/g;
const BRACE_PATH_PATTERN = /\{(?:\/|~[A-Za-z0-9._-]{0,32}\/|[A-Za-z]:\\|\\\\)[^}]*\}/g;
const ANGLE_PATH_PATTERN = /<(?:\/|~[A-Za-z0-9._-]{0,32}\/|[A-Za-z]:\\|\\\\)[^>]*>/g;
const FILE_EXTENSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,64}\.[A-Za-z0-9]{1,8}$/;
const PROSE_CONNECTORS = new Set([
  "a", "after", "an", "and", "are", "as", "at", "because", "before", "by", "error",
  "failed", "for", "from", "in", "into", "is", "no", "not", "of", "on", "onto", "or",
  "since", "the", "to", "was", "were", "when", "where", "while", "with", "without",
]);

function sanitizeName(raw: unknown): string {
  if (typeof raw === "string" && SAFE_NAME_PATTERN.test(raw)) {
    return raw;
  }
  return "Error";
}

function sanitizeCode(raw: unknown): string | undefined {
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const trimmed = String(raw).trim();
  return SAFE_CODE_PATTERN.test(trimmed) ? trimmed : undefined;
}

function sanitizeSyscall(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const firstToken = raw.trim().split(/\s+/, 1)[0] ?? "";
  return SAFE_SYSCALL_PATTERN.test(firstToken) ? firstToken : "syscall";
}

function isPathPrefixDelimiter(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "(" || ch === "=" || ch === ","
    || ch === ":" || ch === "[" || ch === "{" || ch === "<"
    || ch === "'" || ch === '"' || ch === "`";
}

function isHardPathStop(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n"
    || ch === "'" || ch === '"' || ch === "`"
    || ch === "," || ch === ";" || ch === ")" || ch === "]" || ch === "}" || ch === ">";
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTildeUserChar(code: number): boolean {
  return isAsciiLetter(code)
    || (code >= 48 && code <= 57)
    || code === 45
    || code === 46
    || code === 95;
}

function matchPathStart(text: string, index: number): { sep: "/" | "\\"; prefixEnd: number } | null {
  const len = text.length;
  const ch = text[index];
  if (ch === "/") {
    if (index + 1 < len && !isHardPathStop(text[index + 1]!)) {
      return { sep: "/", prefixEnd: index + 1 };
    }
    return null;
  }
  if (ch === "~") {
    let cursor = index + 1;
    const limit = Math.min(len, index + 33);
    while (cursor < limit && isTildeUserChar(text.charCodeAt(cursor))) {
      cursor += 1;
    }
    if (cursor < len && text[cursor] === "/") {
      return { sep: "/", prefixEnd: cursor + 1 };
    }
    return null;
  }
  if (
    index + 2 < len
    && isAsciiLetter(text.charCodeAt(index))
    && text[index + 1] === ":"
    && text[index + 2] === "\\"
  ) {
    return { sep: "\\", prefixEnd: index + 3 };
  }
  if (
    index + 2 < len
    && ch === "\\"
    && text[index + 1] === "\\"
    && !isHardPathStop(text[index + 2]!)
  ) {
    return { sep: "\\", prefixEnd: index + 2 };
  }
  return null;
}

function consumePathToken(text: string, start: number): number {
  let cursor = start;
  const len = text.length;
  while (cursor < len) {
    const ch = text[cursor]!;
    if (isHardPathStop(ch)) break;
    if (ch === ":" && (cursor + 1 >= len || text[cursor + 1] === " ")) {
      break;
    }
    cursor += 1;
  }
  return cursor;
}

function findNextSpacedPathExtension(text: string, start: number, sep: "/" | "\\"): number {
  let cursor = start;
  const len = text.length;
  for (let looked = 0; looked < 4; looked += 1) {
    if (cursor >= len || text[cursor] !== " ") return -1;
    const tokenStart = cursor + 1;
    if (tokenStart >= len || isHardPathStop(text[tokenStart]!)) return -1;
    if (matchPathStart(text, tokenStart) !== null) return -1;
    const tokenEnd = consumePathToken(text, tokenStart);
    if (tokenEnd === tokenStart) return -1;
    const token = text.slice(tokenStart, tokenEnd);
    if (token === "<path>" || token === "<url>" || PROSE_CONNECTORS.has(token.toLowerCase())) {
      return -1;
    }
    const sepIndex = token.indexOf(sep);
    if (sepIndex > 0 || FILE_EXTENSION_TOKEN_PATTERN.test(token)) {
      return tokenEnd;
    }
    cursor = tokenEnd;
  }
  return -1;
}

function redactUnquotedPaths(text: string): string {
  const len = text.length;
  let result = "";
  let i = 0;
  let lastCopied = 0;

  while (i < len) {
    if (i === 0 || isPathPrefixDelimiter(text[i - 1]!)) {
      const start = matchPathStart(text, i);
      if (start) {
        let end = consumePathToken(text, start.prefixEnd);
        while (end < len && text[end] === " ") {
          const extendedEnd = findNextSpacedPathExtension(text, end, start.sep);
          if (extendedEnd === -1) break;
          end = extendedEnd;
        }
        result += text.slice(lastCopied, i) + "<path>";
        i = end;
        lastCopied = end;
        continue;
      }
    }
    i += 1;
  }

  if (lastCopied === 0) return text;
  return result + text.slice(lastCopied);
}

function redactMessageText(raw: string): string {
  let end = Math.min(raw.length, MAX_INSPECT_LENGTH);
  const lf = raw.indexOf("\n");
  if (lf !== -1 && lf < end) end = lf;
  const cr = raw.indexOf("\r");
  if (cr !== -1 && cr < end) end = cr;

  const singleLine = raw.slice(0, end).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const redacted = redactUnquotedPaths(
    singleLine
      .replace(URL_PATTERN, "<url>")
      .replace(SINGLE_QUOTED_PATH_PATTERN, "'<path>'")
      .replace(DOUBLE_QUOTED_PATH_PATTERN, '"<path>"')
      .replace(BACKTICK_QUOTED_PATH_PATTERN, "`<path>`")
      .replace(BRACKET_PATH_PATTERN, "[<path>]")
      .replace(BRACE_PATH_PATTERN, "{<path>}")
      .replace(ANGLE_PATH_PATTERN, "<<path>>"),
  );
  if (redacted.length > MAX_LOG_MESSAGE_LENGTH) {
    return `${redacted.slice(0, MAX_LOG_MESSAGE_LENGTH)}...`;
  }
  return redacted;
}

export function formatSanitizedError(error: unknown): string {
  try {
    if (!(error instanceof Error)) {
      return "Unexpected non-Error failure";
    }

    const name = sanitizeName(error.name);
    const err = error as NodeJS.ErrnoException & { cmd?: unknown; signal?: unknown };
    const code = sanitizeCode(err.code);
    const syscall = sanitizeSyscall(err.syscall);

    if (code && syscall) {
      return `${name}: ${code} (${syscall})`;
    }

    if (typeof err.cmd === "string") {
      const toolMatch = KNOWN_SUBPROCESS_PATTERN.exec(err.cmd);
      const tool = toolMatch ? toolMatch[1] : "subprocess";
      const signal = sanitizeCode(err.signal);
      const details: string[] = [];
      if (code) details.push(`code=${code}`);
      if (signal) details.push(`signal=${signal}`);
      const detailSuffix = details.length > 0 ? details.join("; ") : "unknown";
      return `${name}: ${tool} failed (${detailSuffix})`;
    }

    const rawMessage = typeof err.message === "string" ? err.message : "";
    const sanitizedMessage = redactMessageText(rawMessage);
    if (!sanitizedMessage) {
      return code ? `${name} (${code})` : name;
    }
    return code ? `${name} (${code}): ${sanitizedMessage}` : `${name}: ${sanitizedMessage}`;
  } catch {
    return "Error";
  }
}
