import fs from "fs";
import { Readable } from "stream";

export interface MediaByteRange {
  end: number;
  start: number;
}

export function parseMediaRangeHeader(
  rangeHeader: string | null,
  totalSize: number,
): MediaByteRange | "invalid" | null {
  if (!rangeHeader) return null;
  if (totalSize <= 0) return "invalid";

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return "invalid";

  const [, rawStart = "", rawEnd = ""] = match;
  if (!rawStart && !rawEnd) return "invalid";

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return "invalid";
    }
    return {
      start: Math.max(totalSize - suffixLength, 0),
      end: totalSize - 1,
    };
  }

  const start = Number(rawStart);
  const requestedEnd = rawEnd ? Number(rawEnd) : totalSize - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    requestedEnd < start ||
    start >= totalSize
  ) {
    return "invalid";
  }

  return {
    start,
    end: Math.min(requestedEnd, totalSize - 1),
  };
}

export function fileStreamBody(
  filePath: string,
  range?: MediaByteRange,
): BodyInit {
  const stream = fs.createReadStream(filePath, range);
  return Readable.toWeb(stream) as BodyInit;
}

const FILE_HANDLE_STREAM_CHUNK_BYTES = 64 * 1024;

export function fileHandleStreamBody(
  handle: fs.promises.FileHandle,
  totalSize: number,
  range?: MediaByteRange,
): BodyInit {
  const start = range ? range.start : 0;
  const end = range ? range.end : totalSize - 1;
  if (totalSize <= 0 || end < start) {
    void handle.close().catch(() => {});
    return new Uint8Array(0);
  }

  let position = start;
  const endExclusive = end + 1;
  let cancelled = false;
  let activeRead: Promise<unknown> | null = null;
  let closePromise: Promise<void> | null = null;

  const closeHandle = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      if (activeRead) {
        await activeRead.catch(() => {});
      }
      await handle.close().catch(() => {});
    })();
    return closePromise;
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) {
        await closeHandle();
        return;
      }
      if (position >= endExclusive) {
        await closeHandle();
        if (!cancelled) controller.close();
        return;
      }

      const toRead = Math.min(FILE_HANDLE_STREAM_CHUNK_BYTES, endExclusive - position);
      const buffer = new Uint8Array(toRead);
      const readOp = handle.read(buffer, 0, toRead, position);
      activeRead = readOp;
      try {
        const { bytesRead } = await readOp;
        activeRead = null;
        if (cancelled) {
          await closeHandle();
          return;
        }
        if (bytesRead <= 0) {
          await closeHandle();
          controller.close();
          return;
        }
        position += bytesRead;
        controller.enqueue(bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead));
        if (position >= endExclusive) {
          await closeHandle();
          controller.close();
        }
      } catch (error) {
        activeRead = null;
        await closeHandle();
        if (!cancelled) controller.error(error);
      }
    },
    async cancel() {
      cancelled = true;
      await closeHandle();
    },
  }) as BodyInit;
}

function bufferBody(bytes: Buffer): BodyInit {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

const safeMediaTypes = new Set([
  "image/png", "image/jpeg", "image/gif", "image/avif", "image/webp",
  "audio/aac", "audio/flac", "audio/mp4", "audio/mpeg", "audio/ogg", "audio/opus", "audio/wav", "audio/webm", "audio/x-wav",
  "video/mp4", "video/mpeg", "video/ogg", "video/quicktime", "video/webm",
]);

const allowedEmoticonRasterTypes = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function mediaResponse(body: BodyInit | null, init: ResponseInit): Response {
  const headers = new Headers(init.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
  headers.set("Content-Type", protocolContentType(headers.get("Content-Type")));
  headers.set("Cache-Control", "no-store");
  return new Response(body, { ...init, headers });
}

export function protocolContentType(value: string | null | undefined): string {
  const trimmed = value?.split(";")[0]?.trim().toLowerCase();
  if (trimmed && safeMediaTypes.has(trimmed)) {
    return trimmed;
  }
  return "application/octet-stream";
}

const imageFtypBrands = new Set([
  "avif",
  "avis",
  "heic",
  "heix",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "jp2 ",
  "miaf",
]);

const audioFtypBrands = new Set([
  "M4A ",
  "M4B ",
  "M4P ",
  "mp41",
  "mp42",
  "isom",
  "iso2",
  "iso5",
  "iso6",
  "dash",
  "qt  ",
  "3gp4",
  "3gp5",
  "3gp6",
  "f4a ",
  "mmp4",
]);

function isAsciiWhitespace(byte: number): boolean {
  return (
    byte === 0x20
    || byte === 0x09
    || byte === 0x0a
    || byte === 0x0b
    || byte === 0x0c
    || byte === 0x0d
  );
}

function hasLeadingMarkup(bytes: Buffer): boolean {
  let offset = 0;
  if (
    bytes.length >= 3
    && bytes.readUInt8(0) === 0xef
    && bytes.readUInt8(1) === 0xbb
    && bytes.readUInt8(2) === 0xbf
  ) {
    offset = 3;
  }
  while (offset < bytes.length && isAsciiWhitespace(bytes.readUInt8(offset))) {
    offset += 1;
  }
  return offset < bytes.length && bytes.readUInt8(offset) === 0x3c;
}

function isValidFtypBoxSize(boxSize: number, byteLength: number): boolean {
  return (
    boxSize >= 12
    && boxSize <= 4096
    && boxSize % 4 === 0
    && boxSize <= byteLength
  );
}

function isId3Mp3Header(bytes: Buffer): boolean {
  if (bytes.length < 10 || bytes.toString("latin1", 0, 3) !== "ID3") {
    return false;
  }
  if (bytes.readUInt8(3) === 0xff || bytes.readUInt8(4) === 0xff) {
    return false;
  }
  return (
    bytes.readUInt8(6) < 0x80
    && bytes.readUInt8(7) < 0x80
    && bytes.readUInt8(8) < 0x80
    && bytes.readUInt8(9) < 0x80
  );
}

function isMpegAudioFrameSync(bytes: Buffer): boolean {
  if (bytes.length < 4) {
    return false;
  }
  const b0 = bytes.readUInt8(0);
  const b1 = bytes.readUInt8(1);
  const b2 = bytes.readUInt8(2);
  if (b0 === 0xff && b1 === 0xfe) {
    return false;
  }
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
    return false;
  }
  const version = (b1 >> 3) & 0x03;
  const layer = (b1 >> 1) & 0x03;
  const bitrate = (b2 >> 4) & 0x0f;
  const sampleRate = (b2 >> 2) & 0x03;
  return (
    version !== 0x01
    && layer !== 0x00
    && bitrate !== 0x00
    && bitrate !== 0x0f
    && sampleRate !== 0x03
  );
}

function isMp4AudioFtyp(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.toString("latin1", 4, 8) !== "ftyp") {
    return false;
  }
  const boxSize = bytes.readUInt32BE(0);
  if (!isValidFtypBoxSize(boxSize, bytes.length)) {
    return false;
  }
  const majorBrand = bytes.toString("latin1", 8, 12);
  if (imageFtypBrands.has(majorBrand)) {
    return false;
  }
  let hasAllowedBrand = audioFtypBrands.has(majorBrand);
  const ftypEnd = Math.min(boxSize, bytes.length);
  for (let offset = 16; offset + 4 <= ftypEnd; offset += 4) {
    const compatBrand = bytes.toString("latin1", offset, offset + 4);
    if (imageFtypBrands.has(compatBrand)) {
      return false;
    }
    if (audioFtypBrands.has(compatBrand)) {
      hasAllowedBrand = true;
    }
  }
  return hasAllowedBrand;
}

export function sniffAudioContentType(bytes: Buffer): string | null {
  if (bytes.length < 4 || hasLeadingMarkup(bytes)) {
    return null;
  }
  if (bytes.toString("latin1", 0, 4) === "OggS") {
    return "audio/ogg";
  }
  if (isId3Mp3Header(bytes) || isMpegAudioFrameSync(bytes)) {
    return "audio/mpeg";
  }
  if (bytes.readUInt32BE(0) === 0x1a45dfa3) {
    return "audio/webm";
  }
  if (
    bytes.length >= 12
    && bytes.toString("latin1", 0, 4) === "RIFF"
    && bytes.toString("latin1", 8, 12) === "WAVE"
  ) {
    return "audio/wav";
  }
  if (bytes.toString("latin1", 0, 4) === "fLaC") {
    return "audio/flac";
  }
  if (isMp4AudioFtyp(bytes)) {
    return "audio/mp4";
  }
  return null;
}

const compatibleVideoFallbacks = new Map<string, ReadonlySet<string>>([
  ["audio/mp4", new Set(["video/mp4", "video/quicktime"])],
  ["audio/webm", new Set(["video/webm"])],
  ["audio/ogg", new Set(["video/ogg"])],
]);

export function sniffMediaContentType(bytes: Buffer, fallback?: string | null): string {
  if (
    bytes.length >= 8
    && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(bytes.toString("latin1", 0, 6))) return "image/gif";
  if (
    bytes.length >= 12
    && bytes.subarray(0, 4).toString("latin1") === "RIFF"
    && bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) return "image/webp";
  if (
    bytes.length >= 12
    && isValidFtypBoxSize(bytes.readUInt32BE(0), bytes.length)
    && ["ftypavif", "ftypavis"].includes(bytes.toString("latin1", 4, 12))
  ) return "image/avif";
  if (hasLeadingMarkup(bytes)) return "application/octet-stream";
  const audioType = sniffAudioContentType(bytes);
  if (audioType) {
    const normalizedFallback = protocolContentType(fallback);
    if (compatibleVideoFallbacks.get(audioType)?.has(normalizedFallback)) {
      return normalizedFallback;
    }
    return audioType;
  }
  return protocolContentType(fallback);
}

export function sniffEmoticonRasterContentType(bytes: Buffer): string | null {
  const sniffed = sniffMediaContentType(bytes, null);
  return allowedEmoticonRasterTypes.has(sniffed) ? sniffed : null;
}

export function mediaBufferResponse(
  bytes: Buffer,
  request: Request,
  contentType: string,
  cacheControl: string,
): Response {
  const totalSize = bytes.byteLength;
  const byteRange = parseMediaRangeHeader(
    request.headers.get("range"),
    totalSize,
  );
  if (byteRange === "invalid") {
    return mediaResponse("Range not satisfiable", {
      status: 416,
      headers: {
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
        "Content-Range": `bytes */${totalSize}`,
        "Content-Type": contentType,
      },
    });
  }

  const bodyBytes = byteRange
    ? bytes.subarray(byteRange.start, byteRange.end + 1)
    : bytes;
  const headers: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl,
    "Content-Length": String(bodyBytes.byteLength),
    "Content-Type": contentType,
  };
  if (byteRange) {
    headers["Content-Range"] = `bytes ${byteRange.start}-${byteRange.end}/${totalSize}`;
  }

  const isHead = request.method.toUpperCase() === "HEAD";
  return mediaResponse(isHead ? null : bufferBody(bodyBytes), {
    status: byteRange ? 206 : 200,
    headers,
  });
}
