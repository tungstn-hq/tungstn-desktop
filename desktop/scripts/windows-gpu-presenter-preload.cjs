const { ipcRenderer, sharedTexture } = require("electron");
sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }, { token, decoded }) => {
  const frame = importedSharedTexture.getVideoFrame();
  try {
    const pixels = new Uint8Array(frame.codedWidth * frame.codedHeight * 4);
    const [plane] = await frame.copyTo(pixels, { format: "RGBA" });
    let totalError = 0, samples = 0;
    if (decoded && (frame.codedWidth !== 640 || frame.codedHeight !== 360)) throw new Error("decoded visible aperture mismatch");
    for (let y = decoded ? 8 : 0; y < frame.codedHeight; y += decoded ? 16 : 1) for (let x = decoded ? 8 : 0; x < frame.codedWidth; x += decoded ? 16 : 1) {
      const at = plane.offset + y * plane.stride + x * 4;
      for (let channel = 0; channel < 4; channel++) {
        const black = (Math.floor(x / 16) + Math.floor(y / 16) + token - 1) % 2 === 0;
        const expected = decoded ? [180, Math.floor(y / 2), Math.floor(x / 32) + (token - 1) * 16, 255][channel]
          : (!black && channel === token - 1) || channel === 3 ? 255 : 0;
        const error = Math.abs(pixels[at + channel] - expected);
        totalError += error; samples++;
        if (error > (decoded ? 35 : 1)) throw new Error(`GPU pixel mismatch frame=${token} x=${x} y=${y} channel=${channel} actual=${pixels[at+channel]} expected=${expected}`);
      }
    }
    if (decoded && totalError / samples > 6) throw new Error(`decoded average pixel error ${totalError / samples}`);
    ipcRenderer.send("gpu-fixture-result", { token });
  } catch (error) { ipcRenderer.send("gpu-fixture-result", { error: String(error) }); }
  finally { frame.close(); importedSharedTexture.release(); }
});
window.addEventListener("DOMContentLoaded", () => ipcRenderer.send("gpu-fixture-ready"));
