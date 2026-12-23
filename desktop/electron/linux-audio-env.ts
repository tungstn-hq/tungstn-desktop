const PULSE_PROP_APPLICATION_NAME = "Tungstn";
const PULSE_PROP_APPLICATION_ID = "chat.tungstn";
const PULSE_PROP_MEDIA_ROLE = "Communication";

export interface LinuxSidecarAudioEnvironmentOptions {
  platform: NodeJS.Platform;
  hostPid: number;
  instanceId: string;
  existingPulsePropOverride?: string;
}

interface ParsedPulsePropToken {
  key: string;
  raw: string;
}

function isPulsePropSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function parsePulsePropTokens(input: string): ParsedPulsePropToken[] {
  const tokens: ParsedPulsePropToken[] = [];
  const length = input.length;
  let index = 0;

  while (index < length) {
    while (index < length && isPulsePropSpace(input.charAt(index))) {
      index++;
    }
    if (index >= length) break;

    const tokenStart = index;
    while (
      index < length
      && !isPulsePropSpace(input.charAt(index))
      && input.charAt(index) !== "="
    ) {
      index++;
    }
    const key = input.slice(tokenStart, index);
    const keyEnd = index;

    while (index < length && isPulsePropSpace(input.charAt(index))) {
      index++;
    }

    if (index >= length || input.charAt(index) !== "=") {
      if (key.length > 0) {
        tokens.push({ key, raw: input.slice(tokenStart, keyEnd) });
      }
      continue;
    }

    index++;
    while (index < length && isPulsePropSpace(input.charAt(index))) {
      index++;
    }

    const valueStartChar = input.charAt(index);
    if (index < length && (valueStartChar === '"' || valueStartChar === "'")) {
      const quote = valueStartChar;
      index++;
      while (index < length) {
        const ch = input.charAt(index);
        if (ch === "\\" && index + 1 < length) {
          index += 2;
        } else if (ch === quote) {
          index++;
          break;
        } else {
          index++;
        }
      }
    } else {
      while (index < length && !isPulsePropSpace(input.charAt(index))) {
        index++;
      }
    }

    if (key.length > 0) {
      tokens.push({ key, raw: input.slice(tokenStart, index) });
    }
  }

  return tokens;
}

function formatPulsePropEntry(key: string, value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
  return `${key}="${escaped}"`;
}

/**
 * Merges `entries` into an existing `PULSE_PROP_OVERRIDE` string while
 * preserving non-conflicting tokens and replacing any existing entries whose
 * key matches an entry in `entries`. Output values are double-quoted and
 * escaped for `libpulse`'s `pa_proplist_from_string`.
 */
export function mergePulsePropOverride(
  existing: string | undefined,
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  const normalizedEntries = new Map<string, string>();
  for (const [key, value] of entries) {
    normalizedEntries.set(key, value);
  }

  const preserved = existing
    ? parsePulsePropTokens(existing)
        .filter((token) => !normalizedEntries.has(token.key))
        .map((token) => token.raw)
    : [];

  const formatted = Array.from(normalizedEntries.entries(), ([key, value]) =>
    formatPulsePropEntry(key, value),
  );

  return [...preserved, ...formatted].join(" ");
}

/**
 * Builds sidecar-only Linux audio environment variables so `tungstn-node`
 * tags its own playback streams with a per-launch instance ID and passes
 * self-exclusion metadata to capture workers without mutating Electron's
 * own `process.env`.
 */
export function createLinuxSidecarAudioEnvironment(
  options: LinuxSidecarAudioEnvironmentOptions,
): NodeJS.ProcessEnv {
  if (options.platform !== "linux") {
    return {};
  }

  return {
    TUNGSTN_AUDIO_HOST_PID: String(options.hostPid),
    TUNGSTN_AUDIO_INSTANCE_ID: options.instanceId,
    PULSE_PROP_OVERRIDE: mergePulsePropOverride(
      options.existingPulsePropOverride,
      [
        ["application.name", PULSE_PROP_APPLICATION_NAME],
        ["application.id", PULSE_PROP_APPLICATION_ID],
        ["media.role", PULSE_PROP_MEDIA_ROLE],
        ["tungstn.instance_id", options.instanceId],
      ],
    ),
  };
}
