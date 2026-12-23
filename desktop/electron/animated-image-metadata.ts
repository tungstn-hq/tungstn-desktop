import { runRemoteImage } from "./remote-image-service";

export async function isAnimatedImage(bytes: Buffer): Promise<boolean> {
  try { return await runRemoteImage({ kind: "animated" }, bytes); } catch { return false; }
}
