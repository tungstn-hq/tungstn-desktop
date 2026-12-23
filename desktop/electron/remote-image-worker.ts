import { processRemoteImage } from "./remote-image-process";
import type { RemoteImageJob } from "./remote-image-contract";

process.parentPort.once("message", async ({ data }: { data: { job: RemoteImageJob; bytes: Uint8Array } }) => {
  try {
    const result = await processRemoteImage(data.job, Buffer.from(data.bytes));
    process.parentPort.postMessage({ ok: true, result });
  } catch {
    process.parentPort.postMessage({ ok: false });
  }
});
