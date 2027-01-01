import { processRemoteImage } from "./remote-image-process";
import {
  isRemoteImageError,
  REMOTE_IMAGE_ERROR_MESSAGES,
  type RemoteImageJob,
  type RemoteImageWorkerResponse,
} from "./remote-image-contract";

export async function executeRemoteImageWorkerRequest(
  data: { job: RemoteImageJob; bytes: Uint8Array },
): Promise<RemoteImageWorkerResponse> {
  try {
    const result = await processRemoteImage(data.job, Buffer.from(data.bytes));
    return { ok: true, result };
  } catch (error) {
    if (isRemoteImageError(error)) {
      return {
        ok: false,
        code: error.code,
        message: REMOTE_IMAGE_ERROR_MESSAGES[error.code],
      };
    }
    return {
      ok: false,
      code: "worker_failed",
      message: REMOTE_IMAGE_ERROR_MESSAGES.worker_failed,
    };
  }
}

const parentPort = process.parentPort;
if (parentPort) {
  parentPort.once("message", async ({ data }: { data: { job: RemoteImageJob; bytes: Uint8Array } }) => {
    const response = await executeRemoteImageWorkerRequest(data);
    parentPort.postMessage(response);
  });
}
