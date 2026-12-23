const { ipcRenderer } = require("electron");
ipcRenderer.once("codec-fixture-input", async (_event, fixture) => {
  let decoder;
  const checks = [];
  const seen = new Set();
  let decodeError;
  try {
    if (fixture.units.length !== 4 || fixture.units.map((unit) => unit.type).join() !== "key,delta,key,delta") throw new Error("invalid fixture sequence");
    const config = { codec: fixture.codec === "av1" ? "av01.0.08M.08" : "avc1.42e01f",
      codedWidth: 640, codedHeight: 360, optimizeForLatency: true };
    if (!(await VideoDecoder.isConfigSupported(config)).supported) throw new Error("WebCodecs codec unavailable");
    decoder = new VideoDecoder({ error: (error) => { decodeError = error; }, output: (frame) => {
      checks.push((async () => {
        try {
          const index = fixture.units.findIndex((unit) => unit.timestamp === frame.timestamp);
          if (index < 0 || seen.has(index)) throw new Error("unknown/duplicate frame timestamp");
          seen.add(index);
          if (frame.displayWidth !== 640 || frame.displayHeight !== 360) throw new Error("decoded dimensions differ");
          const pixels = new Uint8Array(frame.allocationSize({ format: "RGBA" }));
          const [plane] = await frame.copyTo(pixels, { format: "RGBA" });
          let total = 0, samples = 0;
          for (let y = 8; y < 360; y += 16) for (let x = 8; x < 640; x += 16) {
            const expected = [180, Math.floor(y / 2), Math.floor(x / 32) + index * 16, 255];
            for (let channel = 0; channel < 4; channel++) {
              const error = Math.abs(pixels[plane.offset + y * plane.stride + x * 4 + channel] - expected[channel]);
              if (error > 35) throw new Error(`decoded pixel mismatch frame=${index} x=${x} y=${y} channel=${channel} error=${error}`);
              total += error; samples++;
            }
          }
          if (total / samples > 6) throw new Error(`average pixel error ${total / samples}`);
        } finally { frame.close(); }
      })());
    } });
    decoder.configure(config);
    for (const unit of fixture.units) {
      decoder.decode(new EncodedVideoChunk({ type: unit.type, timestamp: unit.timestamp, data: Uint8Array.from(unit.data) }));
    }
    await decoder.flush();
    await Promise.all(checks);
    if (decodeError) throw decodeError;
    if (seen.size !== 4) throw new Error(`expected 4 frames, got ${seen.size}`);
    ipcRenderer.send("codec-fixture-result", { count: seen.size });
  } catch (error) { ipcRenderer.send("codec-fixture-result", { error: String(error) }); }
  finally { if (decoder?.state !== "closed") decoder?.close(); }
});
window.addEventListener("DOMContentLoaded", () => ipcRenderer.send("codec-fixture-ready"));
