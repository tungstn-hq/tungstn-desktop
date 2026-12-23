import crypto from "crypto";
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import { sniffAudioContentType } from "./media-protocol-utils";
import { isMxcUrl } from "./mxc-uri";
import type { SoundboardAudioReadResult } from "./preload-api";

export const MAX_SOUNDBOARD_AUDIO_BYTES = 1_048_576;
export const MAX_SOUNDBOARD_AUDIO_BASE64_CHARS =
  Math.ceil(MAX_SOUNDBOARD_AUDIO_BYTES / 3) * 4;
export const SOUNDBOARD_SHA256_PATTERN = /^base64:[A-Za-z0-9+/]{43}=$/;

const MAX_ACCOUNT_ID_LENGTH = 512;
const MAX_MXC_LENGTH = 2048;
const MAX_ROOM_ID_LENGTH = 512;

function hasWhitespaceOrControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export interface ValidatedSoundboardAudioRequest {
  accountId: string;
  mxc: string;
  sha256: string | null;
  roomId: string | null;
}

interface SoundboardSidecarResponse {
  data: string;
  contentType?: string;
  sha256?: string;
}

export interface SoundboardAudioIpcOptions {
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  sidecarInvoke: (
    command: "read_cached_soundboard_audio",
    args: {
      clientId: string;
      mxc: string;
      sha256: string | null;
      roomId?: string | null;
    },
  ) => Promise<unknown>;
  registerHandler?: (
    channel: string,
    listener: Parameters<typeof ipcMain.handle>[1],
  ) => void;
}

export function validateSoundboardAudioRequest(
  raw: unknown,
): ValidatedSoundboardAudioRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Invalid soundboard audio request");
  }

  const record = raw as Record<string, unknown>;
  const rawAccountId = record.accountId;
  if (typeof rawAccountId !== "string") {
    throw new Error("Missing accountId parameter");
  }
  const accountId = rawAccountId.trim();
  if (
    !accountId
    || accountId.length > MAX_ACCOUNT_ID_LENGTH
    || hasWhitespaceOrControlChar(accountId)
  ) {
    throw new Error("Missing accountId parameter");
  }

  const rawMxc = record.mxc;
  if (
    typeof rawMxc !== "string"
    || rawMxc.length > MAX_MXC_LENGTH
    || !isMxcUrl(rawMxc)
  ) {
    throw new Error("Invalid or missing mxc parameter");
  }

  const rawSha256 = record.sha256;
  let sha256: string | null = null;
  if (rawSha256 !== undefined && rawSha256 !== null) {
    if (typeof rawSha256 !== "string") {
      throw new Error("Invalid sha256 parameter");
    }
    const trimmedSha = rawSha256.trim();
    if (trimmedSha.length > 0) {
      if (!SOUNDBOARD_SHA256_PATTERN.test(trimmedSha)) {
        throw new Error("Invalid sha256 parameter");
      }
      sha256 = trimmedSha;
    }
  }

  const rawRoomId = record.roomId;
  let roomId: string | null = null;
  if (rawRoomId !== undefined && rawRoomId !== null) {
    if (typeof rawRoomId !== "string") {
      throw new Error("Invalid roomId parameter");
    }
    const trimmedRoomId = rawRoomId.trim();
    if (trimmedRoomId.length > 0) {
      if (
        trimmedRoomId.length < 2
        || trimmedRoomId.length > MAX_ROOM_ID_LENGTH
        || !trimmedRoomId.startsWith("!")
        || hasWhitespaceOrControlChar(trimmedRoomId)
      ) {
        throw new Error("Invalid roomId parameter");
      }
      roomId = trimmedRoomId;
    }
  }

  return {
    accountId,
    mxc: rawMxc,
    sha256,
    roomId,
  };
}

export function classifySoundboardSidecarError(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const record = error as {
      code?: unknown;
      kind?: unknown;
      httpStatusCode?: unknown;
    };
    if (record.code === "SoundboardPayloadTooLarge") {
      return "Soundboard audio exceeds size limit";
    }
    if (
      record.code === "SoundboardUnsupportedAudio"
      || record.code === "SoundboardHashMismatch"
    ) {
      return "Unsupported or invalid soundboard audio";
    }
    if (
      record.httpStatusCode === 404
      || record.kind === "NotFound"
      || record.kind === "ClientNotFound"
    ) {
      return "Soundboard audio not found";
    }
  }
  return "Soundboard audio fetch failed";
}

export async function readSoundboardAudio(
  rawRequest: unknown,
  sidecarInvoke: SoundboardAudioIpcOptions["sidecarInvoke"],
): Promise<SoundboardAudioReadResult> {
  const req = validateSoundboardAudioRequest(rawRequest);

  let result: SoundboardSidecarResponse | null;
  try {
    result = (await sidecarInvoke("read_cached_soundboard_audio", {
      clientId: req.accountId,
      mxc: req.mxc,
      sha256: req.sha256,
      ...(req.roomId ? { roomId: req.roomId } : {}),
    })) as SoundboardSidecarResponse | null;
  } catch (error) {
    throw new Error(classifySoundboardSidecarError(error));
  }

  if (!result || typeof result.data !== "string") {
    throw new Error("Soundboard audio unavailable");
  }

  if (result.data.length > MAX_SOUNDBOARD_AUDIO_BASE64_CHARS) {
    throw new Error("Soundboard audio exceeds size limit");
  }

  const bytes = Buffer.from(result.data, "base64");
  if (bytes.byteLength > MAX_SOUNDBOARD_AUDIO_BYTES) {
    throw new Error("Soundboard audio exceeds size limit");
  }

  const sniffedContentType = sniffAudioContentType(bytes);
  if (!sniffedContentType || sniffedContentType === "audio/mp4") {
    throw new Error("Unsupported soundboard audio format");
  }

  const actualDigest = `base64:${crypto.createHash("sha256").update(bytes).digest("base64")}`;
  if (req.sha256 && actualDigest !== req.sha256) {
    throw new Error("Soundboard audio integrity check failed");
  }

  // Copy into a dedicated exact-length ArrayBuffer so pooled Node Buffer memory is never exposed.
  const audioBytes = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  audioBytes.set(bytes);

  return {
    bytes: audioBytes,
    contentType: sniffedContentType,
    sha256: actualDigest,
  };
}

export function registerSoundboardAudioIpc(
  options: SoundboardAudioIpcOptions,
): void {
  const register =
    options.registerHandler
    ?? ((channel, listener) => {
      ipcMain.handle(channel, listener);
    });

  registerAllowedIpcHandler(
    register,
    "read-soundboard-audio",
    async (event, rawRequest: unknown) => {
      if (!options.isTrustedIpcSender(event)) {
        throw new Error("Blocked IPC call from untrusted sender");
      }
      return readSoundboardAudio(rawRequest, options.sidecarInvoke);
    },
  );
}
