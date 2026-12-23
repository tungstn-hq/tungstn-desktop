import {
  parseAvatarImageWorkerRequest,
  type AvatarImageWorkerResponse,
} from "./avatar-image-contract";
import { stageAvatarImage } from "./avatar-image-processor";

const parentPort = process.parentPort;
if (!parentPort) {
  throw new Error("Avatar image worker requires an Electron utility process");
}

parentPort.once("message", (event: { data: unknown }) => {
  void processRequest(event.data);
});

async function processRequest(value: unknown): Promise<void> {
  let response: AvatarImageWorkerResponse;
  try {
    const request = parseAvatarImageWorkerRequest(value);
    const result = await stageAvatarImage(request);
    response = { ok: true, mimeType: result.mimeType, animated: result.animated };
  } catch (error) {
    response = {
      ok: false,
      message: error instanceof Error ? error.message : "Avatar processing failed",
    };
  }
  parentPort.postMessage(response);
}
