// Independent TIFF layout reader for qualification, not shipping code.
// Point the decoder at every image IFD, including differently sized SubIFDs.
export function tiffImages(bytes) {
  const little = bytes.toString("ascii", 0, 2) === "II";
  const short = (at) => little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at);
  const long = (at) => little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
  const sizes = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
  const output = [];
  const visited = new Set();
  const visit = (at, path) => {
    if (visited.has(at)) throw new Error("Cyclic fixture TIFF");
    visited.add(at);
    const fields = new Map();
    const count = short(at);
    for (let i = 0; i < count; i++) {
      const field = at + 2 + 12 * i;
      const type = short(field + 2);
      const count = long(field + 4);
      const value = count * sizes[type] <= 4 ? field + 8 : long(field + 8);
      fields.set(short(field), { type, count, value });
    }
    const numbers = (tag) => {
      const field = fields.get(tag);
      if (!field) return [];
      if (![3, 4, 13].includes(field.type)) throw new Error(`Unexpected TIFF reference type ${field.type}`);
      return Array.from({ length: field.count }, (_, i) => field.type === 3 ? short(field.value + 2*i) : long(field.value + 4*i));
    };
    const offsets = numbers(fields.has(324) ? 324 : 273);
    const lengths = numbers(fields.has(325) ? 325 : 279);
    const blocks = offsets.map((offset, i) => bytes.subarray(offset, offset + lengths[i]));
    const image = Buffer.from(bytes);
    if (little) image.writeUInt32LE(at, 4); else image.writeUInt32BE(at, 4);
    // Keep each decoder invocation on one image; a page chain can have mixed
    // sizes, channels, bit depths and codecs.
    image.fill(0, at + 2 + count * 12, at + 6 + count * 12);
    output.push({ path, bytes: image, blocks });
    numbers(330).forEach((child, i) => visit(child, `${path}.SubIFD${i}`));
    const next = long(at + 2 + count * 12);
    if (next) visit(next, `${path}.Next`);
  };
  visit(long(4), "IFD0");
  return output;
}
