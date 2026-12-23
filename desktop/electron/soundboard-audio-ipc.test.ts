import crypto from "crypto";
import { describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import {
  MAX_SOUNDBOARD_AUDIO_BASE64_CHARS,
  MAX_SOUNDBOARD_AUDIO_BYTES,
  classifySoundboardSidecarError,
  readSoundboardAudio,
  registerSoundboardAudioIpc,
  validateSoundboardAudioRequest,
} from "./soundboard-audio-ipc";

function sha256Digest(bytes: Buffer): string {
  return `base64:${crypto.createHash("sha256").update(bytes).digest("base64")}`;
}

describe("soundboard-audio-ipc", () => {
  const sampleOgg = Buffer.concat([
    Buffer.from("OggS\x00\x02\x00\x00", "latin1"),
    Buffer.from("audio-payload-bytes", "latin1"),
  ]);

  it("validates accountId, mxc, optional canonical sha256, and optional roomId parameters", () => {
    const digest = sha256Digest(sampleOgg);
    expect(
      validateSoundboardAudioRequest({
        accountId: " acct-1 ",
        mxc: "mxc://example.org/horn",
        sha256: ` ${digest} `,
        roomId: " !secret:example.org ",
      }),
    ).toEqual({
      accountId: "acct-1",
      mxc: "mxc://example.org/horn",
      sha256: digest,
      roomId: "!secret:example.org",
    });

    expect(
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        roomId: "!opaque-v12-room-id",
      }),
    ).toEqual({
      accountId: "acct-1",
      mxc: "mxc://example.org/horn",
      sha256: null,
      roomId: "!opaque-v12-room-id",
    });

    expect(
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
      }),
    ).toEqual({
      accountId: "acct-1",
      mxc: "mxc://example.org/horn",
      sha256: null,
      roomId: null,
    });

    expect(
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        sha256: "   ",
        roomId: "   ",
      }),
    ).toEqual({
      accountId: "acct-1",
      mxc: "mxc://example.org/horn",
      sha256: null,
      roomId: null,
    });

    expect(() => validateSoundboardAudioRequest(null)).toThrow(
      "Invalid soundboard audio request",
    );
    expect(() => validateSoundboardAudioRequest([])).toThrow(
      "Invalid soundboard audio request",
    );
    expect(() =>
      validateSoundboardAudioRequest({ mxc: "mxc://example.org/horn" }),
    ).toThrow("Missing accountId parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "   ",
        mxc: "mxc://example.org/horn",
      }),
    ).toThrow("Missing accountId parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "a".repeat(513),
        mxc: "mxc://example.org/horn",
      }),
    ).toThrow("Missing accountId parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct 1\n",
        mxc: "mxc://example.org/horn",
      }),
    ).toThrow("Missing accountId parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "https://example.org/a.ogg",
      }),
    ).toThrow("Invalid or missing mxc parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        sha256: "not-a-digest",
      }),
    ).toThrow("Invalid sha256 parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        sha256: 123,
      }),
    ).toThrow("Invalid sha256 parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        roomId: 42,
      }),
    ).toThrow("Invalid roomId parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        roomId: "!",
      }),
    ).toThrow("Invalid roomId parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        roomId: "#not-a-room-id:example.org",
      }),
    ).toThrow("Invalid roomId parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        roomId: "!bad room:example.org",
      }),
    ).toThrow("Invalid roomId parameter");
    expect(() =>
      validateSoundboardAudioRequest({
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        roomId: `!${"a".repeat(512)}`,
      }),
    ).toThrow("Invalid roomId parameter");
  });

  it("blocks untrusted IPC senders before invoking sidecar and registers on the allowlisted channel", async () => {
    const handlers = new Map<string, (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>>();
    const sidecarInvoke = vi.fn(async () => ({
      data: sampleOgg.toString("base64"),
      contentType: "audio/ogg",
      sha256: sha256Digest(sampleOgg),
    }));
    const isTrustedIpcSender = vi.fn(() => false);

    registerSoundboardAudioIpc({
      isTrustedIpcSender,
      sidecarInvoke,
      registerHandler: (channel, listener) => {
        handlers.set(
          channel,
          listener as (event: IpcMainInvokeEvent, raw: unknown) => Promise<unknown>,
        );
      },
    });

    const handler = handlers.get("read-soundboard-audio");
    expect(handler).toBeDefined();

    await expect(
      handler!({} as IpcMainInvokeEvent, {
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
      }),
    ).rejects.toThrow("Blocked IPC call from untrusted sender");
    expect(sidecarInvoke).not.toHaveBeenCalled();

    isTrustedIpcSender.mockReturnValue(true);
    const result = await handler!({} as IpcMainInvokeEvent, {
      accountId: "acct-1",
      mxc: "mxc://example.org/horn",
      sha256: sha256Digest(sampleOgg),
    });
    expect(sidecarInvoke).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      contentType: "audio/ogg",
      sha256: sha256Digest(sampleOgg),
    });
  });

  it("returns dedicated Uint8Array bytes with dual-layer sniffed MIME and verified sha256", async () => {
    const digest = sha256Digest(sampleOgg);
    const sidecarInvoke = vi.fn(async () => ({
      data: sampleOgg.toString("base64"),
      // Deliberately lie about contentType to prove dual-layer sniffing wins.
      contentType: "image/png",
      sha256: digest,
    }));

    const result = await readSoundboardAudio(
      {
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        sha256: digest,
      },
      sidecarInvoke,
    );

    expect(sidecarInvoke).toHaveBeenCalledWith("read_cached_soundboard_audio", {
      clientId: "acct-1",
      mxc: "mxc://example.org/horn",
      sha256: digest,
    });
    expect(result.contentType).toBe("audio/ogg");
    expect(result.sha256).toBe(digest);
    expect(result.bytes).toBeInstanceOf(Uint8Array);
    expect(result.bytes.byteOffset).toBe(0);
    expect(result.bytes.buffer.byteLength).toBe(sampleOgg.byteLength);
    expect(Buffer.from(result.bytes)).toEqual(sampleOgg);

    // When roomId is supplied (strict-E2EE room pack), forward it to sidecar.
    await readSoundboardAudio(
      {
        accountId: "acct-1",
        mxc: "mxc://example.org/horn",
        sha256: digest,
        roomId: "!secret:example.org",
      },
      sidecarInvoke,
    );
    expect(sidecarInvoke).toHaveBeenLastCalledWith("read_cached_soundboard_audio", {
      clientId: "acct-1",
      mxc: "mxc://example.org/horn",
      sha256: digest,
      roomId: "!secret:example.org",
    });
  });

  it("rejects oversized payloads, non-audio magic bytes, sha256 mismatches, and missing sidecar data", async () => {
    const oversized = Buffer.concat([
      Buffer.from("OggS", "latin1"),
      Buffer.alloc(MAX_SOUNDBOARD_AUDIO_BYTES),
    ]);
    await expect(
      readSoundboardAudio(
        { accountId: "acct-1", mxc: "mxc://example.org/huge" },
        vi.fn(async () => ({ data: oversized.toString("base64") })),
      ),
    ).rejects.toThrow("Soundboard audio exceeds size limit");

    await expect(
      readSoundboardAudio(
        { accountId: "acct-1", mxc: "mxc://example.org/huge-b64" },
        vi.fn(async () => ({ data: "A".repeat(MAX_SOUNDBOARD_AUDIO_BASE64_CHARS + 1) })),
      ),
    ).rejects.toThrow("Soundboard audio exceeds size limit");

    const htmlBytes = Buffer.from("<html><script>alert(1)</script></html>", "utf8");
    await expect(
      readSoundboardAudio(
        { accountId: "acct-1", mxc: "mxc://example.org/bad" },
        vi.fn(async () => ({
          data: htmlBytes.toString("base64"),
          contentType: "audio/ogg",
        })),
      ),
    ).rejects.toThrow("Unsupported soundboard audio format");

    const mp4Bytes = Buffer.from([
      0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00,
      0x00, 0x4d, 0x34, 0x41, 0x20,
    ]);
    await expect(
      readSoundboardAudio(
        { accountId: "acct-1", mxc: "mxc://example.org/m4a" },
        vi.fn(async () => ({
          data: mp4Bytes.toString("base64"),
          contentType: "audio/mp4",
        })),
      ),
    ).rejects.toThrow("Unsupported soundboard audio format");

    const wrongDigest = sha256Digest(Buffer.from("OggS-other-clip", "latin1"));
    await expect(
      readSoundboardAudio(
        {
          accountId: "acct-1",
          mxc: "mxc://example.org/horn",
          sha256: wrongDigest,
        },
        vi.fn(async () => ({
          data: sampleOgg.toString("base64"),
          contentType: "audio/ogg",
        })),
      ),
    ).rejects.toThrow("Soundboard audio integrity check failed");

    await expect(
      readSoundboardAudio(
        { accountId: "acct-1", mxc: "mxc://example.org/empty" },
        vi.fn(async () => null),
      ),
    ).rejects.toThrow("Soundboard audio unavailable");
  });

  it("maps sidecar soundboard errors including ClientNotFound, NotFound, 404, size, audio, and hash failures", async () => {
    expect(
      classifySoundboardSidecarError({
        kind: "InvalidInput",
        code: "SoundboardPayloadTooLarge",
      }),
    ).toBe("Soundboard audio exceeds size limit");
    expect(
      classifySoundboardSidecarError({
        kind: "InvalidInput",
        code: "SoundboardUnsupportedAudio",
      }),
    ).toBe("Unsupported or invalid soundboard audio");
    expect(
      classifySoundboardSidecarError({
        kind: "InvalidInput",
        code: "SoundboardHashMismatch",
      }),
    ).toBe("Unsupported or invalid soundboard audio");
    expect(classifySoundboardSidecarError({ kind: "NotFound" })).toBe(
      "Soundboard audio not found",
    );
    expect(classifySoundboardSidecarError({ kind: "ClientNotFound" })).toBe(
      "Soundboard audio not found",
    );
    expect(
      classifySoundboardSidecarError({ kind: "Network", httpStatusCode: 404 }),
    ).toBe("Soundboard audio not found");
    expect(
      classifySoundboardSidecarError({ kind: "Network", httpStatusCode: 500 }),
    ).toBe("Soundboard audio fetch failed");

    await expect(
      readSoundboardAudio(
        { accountId: "acct-1", mxc: "mxc://example.org/missing" },
        vi.fn(async () => {
          throw { kind: "ClientNotFound", message: "retired account" };
        }),
      ),
    ).rejects.toThrow("Soundboard audio not found");
  });
});
