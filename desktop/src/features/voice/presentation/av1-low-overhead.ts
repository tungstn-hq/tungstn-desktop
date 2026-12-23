const OBU_TYPE_SEQUENCE_HEADER = 1;
const OBU_TYPE_TEMPORAL_DELIMITER = 2;
const OBU_TYPE_FRAME_HEADER = 3;
const OBU_TYPE_FRAME = 6;
const TEMPORAL_DELIMITER_OBU = Uint8Array.of(
  (OBU_TYPE_TEMPORAL_DELIMITER << 3) | 0x02,
  0,
);

export interface Av1FrameInspection {
  frameType: number | null;
  hasSequenceHeader: boolean;
  keyFrame: boolean | null;
  obuTypes: number[];
  reducedStillPictureHeader: boolean | null;
  valid: boolean;
}

export function inspectAv1Frame(data: ArrayBuffer): Av1FrameInspection {
  const bytes = new Uint8Array(data);
  const obuTypes: number[] = [];
  let offset = 0;
  let frameHeaderByte: number | null = null;
  let hasSequenceHeader = false;
  let reducedStillPictureHeader: boolean | null = null;

  while (offset < bytes.length) {
    const header = bytes[offset++];
    if (header === undefined || (header & 0x81) !== 0) {
      return invalidInspection(obuTypes);
    }

    const obuType = (header >> 3) & 0x0f;
    obuTypes.push(obuType);
    if ((header & 0x04) !== 0) {
      if (offset >= bytes.length) return invalidInspection(obuTypes);
      offset += 1;
    }

    let payloadEnd = bytes.length;
    if ((header & 0x02) !== 0) {
      const size = readLeb128(bytes, offset);
      if (!size) return invalidInspection(obuTypes);
      offset = size.nextOffset;
      payloadEnd = offset + size.value;
      if (payloadEnd > bytes.length) return invalidInspection(obuTypes);
    }

    const firstPayloadByte = bytes[offset];
    if (obuType === OBU_TYPE_SEQUENCE_HEADER && firstPayloadByte !== undefined) {
      hasSequenceHeader = true;
      reducedStillPictureHeader = (firstPayloadByte & 0x08) !== 0;
    }
    if (
      frameHeaderByte === null
      && (obuType === OBU_TYPE_FRAME_HEADER || obuType === OBU_TYPE_FRAME)
      && firstPayloadByte !== undefined
    ) {
      frameHeaderByte = firstPayloadByte;
    }

    offset = payloadEnd;
  }

  if (frameHeaderByte === null) {
    return {
      frameType: null,
      hasSequenceHeader,
      keyFrame: null,
      obuTypes,
      reducedStillPictureHeader,
      valid: true,
    };
  }
  if (reducedStillPictureHeader) {
    return {
      frameType: 0,
      hasSequenceHeader,
      keyFrame: true,
      obuTypes,
      reducedStillPictureHeader,
      valid: true,
    };
  }

  const showExistingFrame = (frameHeaderByte & 0x80) !== 0;
  const frameType = showExistingFrame ? null : (frameHeaderByte >> 5) & 0x03;
  return {
    frameType,
    hasSequenceHeader,
    keyFrame: frameType === null ? false : frameType === 0,
    obuTypes,
    reducedStillPictureHeader,
    valid: true,
  };
}

export function ensureAv1TemporalDelimiter(data: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(data);
  const firstByte = bytes[0];
  const firstObuType = firstByte === undefined ? null : (firstByte >> 3) & 0x0f;
  if (firstObuType === OBU_TYPE_TEMPORAL_DELIMITER) return data;

  const result = new Uint8Array(TEMPORAL_DELIMITER_OBU.length + bytes.length);
  result.set(TEMPORAL_DELIMITER_OBU);
  result.set(bytes, TEMPORAL_DELIMITER_OBU.length);
  return result.buffer;
}

function invalidInspection(obuTypes: number[]): Av1FrameInspection {
  return {
    frameType: null,
    hasSequenceHeader: false,
    keyFrame: null,
    obuTypes,
    reducedStillPictureHeader: null,
    valid: false,
  };
}

function readLeb128(
  bytes: Uint8Array,
  startOffset: number,
): { nextOffset: number; value: number } | null {
  let offset = startOffset;
  let value = 0;
  let shift = 0;
  while (offset < bytes.length && shift <= 49) {
    const byte = bytes[offset++];
    if (byte === undefined) return null;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { nextOffset: offset, value };
    shift += 7;
  }
  return null;
}
