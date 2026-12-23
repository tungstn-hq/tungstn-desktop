import { uploadFileGrants } from "./upload-file-ipc";
import * as electron from "electron";
import type {
  IpcMainInvokeEvent,
  UtilityProcess,
} from "electron";
import path from "node:path";
import { imageWorkerEnv } from "./image-worker-env";
import {
  isAvatarImageWorkerResponse,
  parseAvatarImageRequest,
  type AvatarImageRequest,
  type AvatarImageTarget,
  type AvatarImageWorkerRequest,
} from "./avatar-image-contract";
import {
  formatCoreInvokeFailure,
  normalizeInvokeError,
  toCoreInvokeErrorPayload,
} from "./core-invoke-error";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import type { SidecarCommandId } from "./sidecar-service";

const AVATAR_PROCESSING_TIMEOUT_MS = 60_000;
const AVATAR_FILE_COMMANDS = {
  profile: "set_avatar_file",
  room: "set_room_avatar_file",
  space: "set_space_avatar_file",
  "profile-banner": "set_profile_banner_file",
  "space-banner": "set_space_banner_file",
  "member-card-background": "set_member_card_background_file",
} as const satisfies Record<AvatarImageTarget["kind"], SidecarCommandId>;

interface AvatarImageServiceOptions {
  dirname: string;
  isDev: boolean;
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
  sidecarInvoke: (
    command: SidecarCommandId,
    args: unknown,
  ) => Promise<unknown>;
}

export class AvatarImageService {
  private readonly workers = new Set<UtilityProcess>();

  constructor(private readonly options: AvatarImageServiceOptions) {}

  registerIpc(): void {
    registerAllowedIpcHandler(
      (channel, listener) => {
        electron.ipcMain.handle(channel, listener);
      },
      "save-avatar-image",
      async (event, args: unknown) => {
        if (!this.options.isTrustedIpcSender(event)) {
          throw new Error("Blocked IPC call from untrusted sender");
        }

        try {
          const request = parseAvatarImageRequest(args);
          await uploadFileGrants.withFile(event.sender.id, request.grantId, "avatar", path => this.saveAvatarImage(request, path));
          return undefined;
        } catch (error) {
          const normalized = normalizeInvokeError(error);
          const diagnosticArgs = avatarDiagnosticArgs(args);
          if (this.options.isDev) {
            console.warn(
              formatCoreInvokeFailure(
                "save-avatar-image",
                diagnosticArgs,
                normalized.message,
              ),
            );
          } else {
            console.warn("[avatar-image] Save failed");
          }
          return toCoreInvokeErrorPayload(error);
        }
      },
    );
  }

  dispose(): void {
    for (const worker of this.workers) worker.kill();
    this.workers.clear();
  }

  private async saveAvatarImage(request: AvatarImageRequest, sourcePath: string): Promise<void> {
    const outputPath = path.join(path.dirname(sourcePath), "avatar-image");
    const { mimeType, animated } = await this.runWorker({
      crop: request.crop,
      outputPath,
      sourcePath,
      targetKind: request.target.kind,
    });
    const { command, args } = sidecarAvatarRequest(
      request.target,
      outputPath,
      mimeType,
      animated,
      request.skipMetadataStripping === true,
    );
    await this.options.sidecarInvoke(command, args);
  }

  private runWorker(
    request: AvatarImageWorkerRequest,
  ): Promise<{ mimeType: string; animated: boolean }> {
    return new Promise((resolve, reject) => {
      if (this.workers.size >= 2) {
        reject(new Error("Too many avatar image jobs"));
        return;
      }
      const isPackaged = "app" in electron && electron.app?.isPackaged === true;
      const worker = electron.utilityProcess.fork(
        path.join(this.options.dirname, "avatar-image-worker.js"),
        [],
        {
          serviceName: "Tungstn Avatar Image Processor",
          stdio: "ignore",
          env: imageWorkerEnv({
            isPackaged,
            electronDir: this.options.dirname,
            resourcesPath: process.resourcesPath,
          }),
        },
      );
      this.workers.add(worker);
      let settled = false;

      const finish = (
        result:
          | { ok: true; mimeType: string; animated: boolean }
          | { ok: false; error: Error },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        worker.kill();
        if (result.ok) resolve({ mimeType: result.mimeType, animated: result.animated });
        else reject(result.error);
      };

      const timeout = setTimeout(() => {
        finish({
          ok: false,
          error: new Error("Avatar processing timed out"),
        });
      }, AVATAR_PROCESSING_TIMEOUT_MS);

      worker.once("message", (message: unknown) => {
        if (!isAvatarImageWorkerResponse(message)) {
          finish({
            ok: false,
            error: new Error("Avatar processor returned an invalid response"),
          });
          return;
        }
        if (message.ok) {
          finish({ ok: true, mimeType: message.mimeType, animated: Boolean(message.animated) });
        } else {
          finish({ ok: false, error: new Error(message.message) });
        }
      });
      worker.once("error", (_type, location) => {
        finish({
          ok: false,
          error: new Error(`Avatar processor failed at ${location}`),
        });
      });
      worker.once("exit", (code) => {
        this.workers.delete(worker);
        finish({
          ok: false,
          error: new Error(`Avatar processor exited with code ${code}`),
        });
      });
      worker.once("spawn", () => {
        worker.postMessage(request);
      });
    });
  }
}

function sidecarAvatarRequest(
  target: AvatarImageTarget,
  stagedPath: string,
  mimeType: string,
  animated: boolean,
  skipMetadataStripping: boolean,
): { command: SidecarCommandId; args: Record<string, string | boolean> } {
  const bypass: Record<string, boolean> = skipMetadataStripping
    ? { skipMetadataStripping: true }
    : {};
  if (target.kind === "profile") {
    return {
      command: AVATAR_FILE_COMMANDS.profile,
      args: { clientId: target.clientId, path: stagedPath, mimeType, ...bypass },
    };
  }
  if (target.kind === "profile-banner") {
    return {
      command: AVATAR_FILE_COMMANDS["profile-banner"],
      args: { clientId: target.clientId, path: stagedPath, mimeType, ...bypass },
    };
  }
  if (target.kind === "member-card-background") {
    return {
      command: AVATAR_FILE_COMMANDS["member-card-background"],
      args: { clientId: target.clientId, path: stagedPath, mimeType, animated, ...bypass },
    };
  }
  if (target.kind === "room") {
    return {
      command: AVATAR_FILE_COMMANDS.room,
      args: {
        clientId: target.clientId,
        roomId: target.roomId,
        path: stagedPath,
        mimeType,
        ...bypass,
      },
    };
  }
  if (target.kind === "space-banner") {
    return {
      command: AVATAR_FILE_COMMANDS["space-banner"],
      args: {
        clientId: target.clientId,
        spaceId: target.spaceId,
        path: stagedPath,
        mimeType,
        ...bypass,
      },
    };
  }
  return {
    command: AVATAR_FILE_COMMANDS.space,
    args: {
      clientId: target.clientId,
      spaceId: target.spaceId,
      path: stagedPath,
      mimeType,
      ...bypass,
    },
  };
}

function avatarDiagnosticArgs(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  return { target: (value as { target?: unknown }).target };
}
