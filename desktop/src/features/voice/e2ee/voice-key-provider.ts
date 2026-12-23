import * as LiveKit from "livekit-client";
import type { KeyInfo } from "livekit-client";

function decodeMatrixRtcKey(keyB64: string): Uint8Array<ArrayBuffer> {
  const normalized = keyB64.replace(/-/g, "+").replace(/_/g, "/");
  const padding = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padding);
  const binary = atob(padded);
  const keyBytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    keyBytes[i] = binary.charCodeAt(i);
  }
  return keyBytes;
}

function matrixRtcKeyBytesEqual(
  left: Uint8Array<ArrayBuffer>,
  right: Uint8Array<ArrayBuffer>,
): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Key provider for room voice E2EE. It mirrors Element Call's MatrixKeyProvider
 * shape while using MatrixRTC sender-key metadata for key epochs.
 */
export class MatrixVoiceKeyProvider extends LiveKit.BaseKeyProvider {
  private readonly matrixRtcKeyInfoMap = new Map<string, KeyInfo>();
  private readonly matrixRtcKeyMetadataMap = new Map<
    string,
    { sentTs: number; keyBytes: Uint8Array<ArrayBuffer> }
  >();
  private readonly latestRemoteKeySentTs = new Map<string, number>();
  private latestLocalKeyIndex = 0;

  constructor() {
    super({ sharedKey: false, ratchetWindowSize: 0, keyringSize: 256 });
  }

  async setKeyAtIndex(
    keyB64: string,
    participantIdentity: string,
    keyIndex: number,
    options: { local?: boolean; sentTs?: number } = {},
  ): Promise<boolean> {
    const keyInfoId = `${participantIdentity}-${keyIndex}`;
    const sentTs = options.sentTs;
    const existing = this.matrixRtcKeyMetadataMap.get(keyInfoId);
    if (!options.local && sentTs !== undefined) {
      if (existing && existing.sentTs >= sentTs) {
        return false;
      }
    }

    const keyBytes = decodeMatrixRtcKey(keyB64);
    if (
      !options.local &&
      sentTs !== undefined &&
      existing &&
      matrixRtcKeyBytesEqual(existing.keyBytes, keyBytes)
    ) {
      const latestSentTs = this.latestRemoteKeySentTs.get(participantIdentity);
      existing.sentTs = sentTs;
      if (latestSentTs === undefined || sentTs >= latestSentTs) {
        this.latestRemoteKeySentTs.set(participantIdentity, sentTs);
      }
      return false;
    }
    const material = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      "HKDF",
      false,
      ["deriveBits", "deriveKey"],
    );
    const keyInfo = { key: material, participantIdentity, keyIndex };
    this.matrixRtcKeyInfoMap.set(keyInfoId, keyInfo);

    let updateCurrentKeyIndex = true;
    if (options.local) {
      this.latestLocalKeyIndex = keyIndex;
    } else if (sentTs !== undefined) {
      const latestSentTs = this.latestRemoteKeySentTs.get(participantIdentity);
      updateCurrentKeyIndex = latestSentTs === undefined || sentTs >= latestSentTs;
      this.matrixRtcKeyMetadataMap.set(keyInfoId, {
        sentTs,
        keyBytes: keyBytes.slice(),
      });
      if (updateCurrentKeyIndex) {
        this.latestRemoteKeySentTs.set(participantIdentity, sentTs);
      }
    }

    this.emit(LiveKit.KeyProviderEvent.SetKey, keyInfo, updateCurrentKeyIndex);
    return true;
  }

  override getKeys(): KeyInfo[] {
    return Array.from(this.matrixRtcKeyInfoMap.values());
  }

  override getLatestManuallySetKeyIndex(): number {
    return this.latestLocalKeyIndex;
  }
}
