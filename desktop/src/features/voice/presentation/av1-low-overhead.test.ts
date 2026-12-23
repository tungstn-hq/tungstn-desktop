import { describe, expect, it } from "vitest";
import { ensureAv1TemporalDelimiter, inspectAv1Frame } from "./av1-low-overhead";

describe("inspectAv1Frame", () => {
  it.each([
    [0x10, 0, true],
    [0x30, 1, false],
    [0x50, 2, false],
    [0x70, 3, false],
    [0x80, null, false],
  ])("classifies frame header byte %#", (frameHeader, frameType, keyFrame) => {
    const inspection = inspectAv1Frame(obu(6, [frameHeader]));

    expect(inspection).toMatchObject({
      frameType,
      keyFrame,
      obuTypes: [6],
      valid: true,
    });
  });

  it("treats a reduced still-picture frame as a key frame", () => {
    const inspection = inspectAv1Frame(concatenate(
      obu(1, [0x08]),
      obu(6, [0xff]),
    ));

    expect(inspection).toMatchObject({
      frameType: 0,
      hasSequenceHeader: true,
      keyFrame: true,
      obuTypes: [1, 6],
      reducedStillPictureHeader: true,
      valid: true,
    });
  });

  it("reports malformed OBU sizes without guessing a frame type", () => {
    const inspection = inspectAv1Frame(Uint8Array.of(0x32, 0x02, 0x10).buffer);

    expect(inspection).toMatchObject({
      frameType: null,
      keyFrame: null,
      valid: false,
    });
  });
});

describe("ensureAv1TemporalDelimiter", () => {
  it("prepends the temporal delimiter removed by AV1 RTP packetization", () => {
    const frame = obu(6, [0x10]);

    const normalized = ensureAv1TemporalDelimiter(frame);

    expect([...new Uint8Array(normalized).slice(0, 2)]).toEqual([0x12, 0]);
    expect(inspectAv1Frame(normalized)).toMatchObject({
      keyFrame: true,
      obuTypes: [2, 6],
      valid: true,
    });
  });

  it("does not copy a temporal unit that already has a delimiter", () => {
    const temporalUnit = concatenate(obu(2, []), obu(6, [0x10]));

    expect(ensureAv1TemporalDelimiter(temporalUnit)).toBe(temporalUnit);
  });
});

function obu(type: number, payload: number[]): ArrayBuffer {
  return Uint8Array.of((type << 3) | 0x02, payload.length, ...payload).buffer;
}

function concatenate(...buffers: ArrayBuffer[]): ArrayBuffer {
  const chunks = buffers.map((buffer) => new Uint8Array(buffer));
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result.buffer;
}
