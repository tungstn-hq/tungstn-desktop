import type { ElectronAPI } from "./preload-api";
import { EventEmitter } from "node:events";
import { Buffer } from "node:buffer";
import { copyFile, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAttachmentUploadIpc } from "./attachment-upload-ipc";
import { AvatarImageService } from "./avatar-image-service";
import { registerStagedImageUploadIpc } from "./staged-image-upload-ipc";
import { registerUploadFileIpc } from "./upload-file-ipc";

const { getPath, handlers, picker, fork, expose, invoke } = vi.hoisted(() => ({
  getPath: vi.fn(), handlers: new Map(), picker: vi.fn(), fork: vi.fn(), expose: vi.fn(), invoke: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { getPath }, BrowserWindow: { fromWebContents: () => ({}) }, dialog: { showOpenDialog: picker },
  ipcMain: { handle: (channel: string, fn: unknown) => handlers.set(channel, fn) },
  utilityProcess: { fork }, shell: {}, contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: { invoke, on: vi.fn(), send: vi.fn(), sendSync: () => [] }, sharedTexture: { setSharedTextureReceiver: vi.fn() },
}));
const sender = { sender: { id: 12, isDestroyed: () => false } };
const sidecarInvoke = vi.fn();
const upload = { clientId: "alice", roomId: "!room:example.org", filename: "note.txt", mimeType: "text/plain" };
const avatar = { target: { kind: "profile", clientId: "alice" }, crop: { positionX: 0.5, positionY: 0.5, zoom: 1 } };
let root: string;
let api: ElectronAPI;
const transfer = (op: string, args: object) => handlers.get("upload-file-transfer")(sender, op, args);

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "desktop-upload-test-"));
  getPath.mockReturnValue(root);
  const common = { isDev: false, isTrustedIpcSender: () => true, sidecarInvoke };
  registerUploadFileIpc(common.isTrustedIpcSender);
  registerAttachmentUploadIpc({ ...common, cancelAttachmentUpload: vi.fn() });
  registerStagedImageUploadIpc(common);
  new AvatarImageService({ ...common, dirname: root }).registerIpc();
  invoke.mockImplementation((channel, ...args) => handlers.get(channel)(sender, ...args));
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  await import("./preload");
  api = expose.mock.calls[0]![1];

});
beforeEach(() => vi.clearAllMocks());
afterAll(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe("upload file IPC", () => {
  it("requires a grant before invoking either privileged consumer", async () => {
    const selected = path.join(root, "photo.png");
    await writeFile(selected, "fixture");
    for (const request of [{ ...upload, path: selected }, { ...upload, grantId: selected }]) {
      await handlers.get("upload-attachment-file")(sender, request);
    }
    for (const request of [{ ...avatar, sourcePath: selected }, { ...avatar, grantId: selected }]) {
      await handlers.get("save-avatar-image")(sender, request);
    }
    expect(sidecarInvoke).not.toHaveBeenCalled();
    expect(fork).not.toHaveBeenCalled();
  });

  it("pins a picked file, binds the snapshot to the sender, and consumes it once", async () => {
    const selected = path.join(root, "selected.txt");
    await writeFile(selected, "original");
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [selected] });
    const [grant] = await transfer("pick", { purpose: "attachment" });
    expect(grant).toMatchObject({ filename: "selected.txt", size: 8, mimeType: "text/plain" });
    await writeFile(selected, "changed");
    const args = { grantId: grant.grantId, offset: 0 };
    await expect(handlers.get("upload-file-transfer")({ sender: { id: 99 } }, "read", args)).rejects.toThrow();
    expect(Buffer.from(await transfer("read", args)).toString()).toBe("original");
    sidecarInvoke.mockImplementationOnce(async (_command, request) => readFile(request.path, "utf8"));
    const submit = () => handlers.get("upload-attachment-file")(sender, { ...upload, grantId: grant.grantId });
    expect(await submit()).toBe("original");
    await submit();
    expect(sidecarInvoke).toHaveBeenCalledTimes(1);
    expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);
  });

  it("bounds byte staging and rejects partial, oversized avatar and wrong-purpose grants", async () => {
    await expect(transfer("begin", { purpose: "avatar", size: 50 * 1024 * 1024 + 1 })).rejects.toThrow();
    const largeAttachment = await transfer("begin", { purpose: "attachment", size: 300 * 1024 * 1024 });
    await transfer("discard", { grantId: largeAttachment });
    const grantId = await transfer("begin", { purpose: "attachment", size: 2 });
    await expect(transfer("append", { grantId, bytes: Uint8Array.of(1, 2, 3) })).rejects.toThrow();
    const partial = await transfer("begin", { purpose: "attachment", size: 2 });
    await transfer("append", { grantId: partial, bytes: Uint8Array.of(1) });
    await handlers.get("upload-attachment-file")(sender, { ...upload, grantId: partial });
    const wrong = await transfer("begin", { purpose: "attachment", size: 0 });
    await handlers.get("save-avatar-image")(sender, { ...avatar, grantId: wrong });
    expect(fork).not.toHaveBeenCalled();
    expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);
  });

  it("sends a dropped File in bounded chunks and submits only its grant", async () => {
    const file = new File([new Uint8Array(1024 * 1024 + 17)], "dropped.bin");
    sidecarInvoke.mockImplementationOnce(async (_command, request) => ({ size: (await readFile(request.path)).length }));
    expect(await api.uploadAttachmentFile!({ ...upload, file })).toEqual({ size: file.size });
    expect(invoke.mock.calls.filter(([, op]) => op === "append").map(([, , args]) => args.bytes.byteLength))
      .toEqual([1024 * 1024, 17]);
    expect(invoke.mock.calls.at(-1)?.[1]).toMatchObject({ grantId: expect.any(String) });
    expect(invoke.mock.calls.at(-1)?.[1]).not.toHaveProperty("path");
  });

  it("stages an avatar File and removes both input and output when the sidecar finishes", async () => {
    fork.mockImplementationOnce(() => {
      const worker = Object.assign(new EventEmitter(), {
        kill: vi.fn(() => {
          worker.emit("exit", 0);
        }),
        async postMessage(job: { sourcePath: string; outputPath: string }) {
          await copyFile(job.sourcePath, job.outputPath);
          worker.emit("message", { ok: true, mimeType: "image/png", animated: false });
        },
      });
      queueMicrotask(() => worker.emit("spawn"));
      return worker;
    });
    sidecarInvoke.mockImplementationOnce(async (command, request) => {
      expect(command).toBe("set_avatar_file");
      expect(path.basename(request.path)).toBe("avatar-image");
      expect(await readFile(request.path, "utf8")).toBe("avatar fixture");
    });
    await api.saveAvatarImage({
      file: new File(["avatar fixture"], "profile.png", { type: "image/png" }),
      crop: avatar.crop, target: { kind: "profile", clientId: "alice" },
    });
    expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);
  });

  it("routes profile-banner and member-card-background targets to their sidecar commands with animated flag", async () => {
    fork.mockImplementation(() => {
      const worker = Object.assign(new EventEmitter(), {
        kill: vi.fn(() => {
          worker.emit("exit", 0);
        }),
        async postMessage(job: { sourcePath: string; outputPath: string; targetKind: string }) {
          await copyFile(job.sourcePath, job.outputPath);
          worker.emit("message", {
            ok: true,
            mimeType: "image/webp",
            animated: job.targetKind === "member-card-background",
          });
        },
      });
      queueMicrotask(() => worker.emit("spawn"));
      return worker;
    });

    await api.saveAvatarImage({
      file: new File(["banner fixture"], "banner.png", { type: "image/png" }),
      crop: avatar.crop,
      target: { kind: "profile-banner", clientId: "alice" },
    });
    expect(sidecarInvoke).toHaveBeenCalledWith(
      "set_profile_banner_file",
      expect.objectContaining({ clientId: "alice", mimeType: "image/webp" }),
    );

    await api.saveAvatarImage({
      file: new File(["card fixture"], "card.gif", { type: "image/gif" }),
      crop: avatar.crop,
      target: { kind: "member-card-background", clientId: "alice" },
    });
    expect(sidecarInvoke).toHaveBeenCalledWith(
      "set_member_card_background_file",
      expect.objectContaining({ clientId: "alice", mimeType: "image/webp", animated: true }),
    );

    await api.saveAvatarImage({
      file: new File(["space banner fixture"], "space-banner.webp", { type: "image/webp" }),
      crop: avatar.crop,
      target: { kind: "space-banner", clientId: "alice", spaceId: "!space:example.org" },
      skipMetadataStripping: true,
    });
    expect(sidecarInvoke).toHaveBeenCalledWith(
      "set_space_banner_file",
      expect.objectContaining({
        clientId: "alice",
        spaceId: "!space:example.org",
        mimeType: "image/webp",
        skipMetadataStripping: true,
      }),
    );
    expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);
  });

  it("stages custom emoticon and role tag icon uploads through grants and rejects wrong-purpose or oversized grants", async () => {
    const emojiFile = new File(["GIF89aemoji"], "wave.gif", { type: "image/gif" });
    sidecarInvoke.mockImplementationOnce(async (command, request) => {
      expect(command).toBe("create_room_emoticon_file");
      expect(request).toMatchObject({
        clientId: "alice",
        roomId: "!room:example.org",
        stateKey: "",
        shortcode: "wave",
        usage: "Emoji",
        mimeType: "image/gif",
      });
      expect(await readFile(request.path, "utf8")).toBe("GIF89aemoji");
    });

    await api.uploadEmoticonFile!({
      kind: "create-room-emoticon",
      clientId: "alice",
      roomId: "!room:example.org",
      stateKey: "",
      shortcode: "wave",
      usage: "Emoji",
      file: emojiFile,
      mimeType: "image/gif",
    });

    const roleIconFile = new File(["PNGICON"], "badge.png", { type: "image/png" });
    sidecarInvoke.mockImplementationOnce(async (command, request) => {
      expect(command).toBe("upload_power_level_tag_icon_file");
      expect(request).toMatchObject({
        clientId: "alice",
        roomId: "!room:example.org",
        mimeType: "image/png",
      });
      expect(await readFile(request.path, "utf8")).toBe("PNGICON");
      return "mxc://example.org/tag-icon";
    });

    const mxc = await api.uploadPowerLevelTagIconFile!({
      clientId: "alice",
      roomId: "!room:example.org",
      file: roleIconFile,
      mimeType: "image/png",
    });
    expect(mxc).toBe("mxc://example.org/tag-icon");

    // Wrong-purpose grant must be rejected and cleaned up without invoking the sidecar.
    const wrongPurpose = await transfer("begin", { purpose: "attachment", size: 0 });
    const rejected = await handlers.get("upload-emoticon-file")(sender, {
      kind: "create-account-emoticon",
      clientId: "alice",
      stateKey: "Personal",
      shortcode: "cat",
      usage: "Emoji",
      grantId: wrongPurpose,
      mimeType: "image/png",
    });
    expect(rejected).toMatchObject({ __coreInvokeError: true });

    await expect(transfer("begin", { purpose: "emoticon", size: 8 * 1024 * 1024 + 1 })).rejects.toThrow("8 MiB");
    await expect(transfer("begin", { purpose: "role-icon", size: 8 * 1024 * 1024 + 1 })).rejects.toThrow("8 MiB");
    expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);
  });

  it("forwards skipMetadataStripping only when explicitly true and rejects non-boolean values", async () => {
    const file = new File(["avif-bytes"], "photo.avif", { type: "image/avif" });
    sidecarInvoke.mockResolvedValueOnce({ filename: "photo.avif" });
    await api.uploadAttachmentFile!({ ...upload, file, skipMetadataStripping: true });
    expect(sidecarInvoke).toHaveBeenLastCalledWith(
      "upload_attachment_file",
      expect.objectContaining({ skipMetadataStripping: true }),
    );

    sidecarInvoke.mockResolvedValueOnce({ filename: "photo.avif" });
    await api.uploadAttachmentFile!({ ...upload, file });
    expect(sidecarInvoke.mock.calls.at(-1)?.[1]).not.toHaveProperty("skipMetadataStripping");

    const badAttachment = await handlers.get("upload-attachment-file")(sender, {
      ...upload,
      grantId: "11111111-1111-4111-8111-111111111111",
      skipMetadataStripping: "yes",
    });
    expect(badAttachment).toMatchObject({ __coreInvokeError: true });

    fork.mockImplementationOnce(() => {
      const worker = Object.assign(new EventEmitter(), {
        kill: vi.fn(() => {
          worker.emit("exit", 0);
        }),
        async postMessage(job: { sourcePath: string; outputPath: string }) {
          await copyFile(job.sourcePath, job.outputPath);
          worker.emit("message", { ok: true, mimeType: "image/webp", animated: false });
        },
      });
      queueMicrotask(() => worker.emit("spawn"));
      return worker;
    });
    sidecarInvoke.mockResolvedValueOnce({ version: 1, url: "mxc://example.org/bg", animated: false });
    await api.saveAvatarImage({
      file: new File(["card"], "card.webp", { type: "image/webp" }),
      crop: avatar.crop,
      target: { kind: "member-card-background", clientId: "alice" },
      skipMetadataStripping: true,
    });
    expect(sidecarInvoke).toHaveBeenLastCalledWith(
      "set_member_card_background_file",
      expect.objectContaining({ clientId: "alice", skipMetadataStripping: true }),
    );

    const badAvatar = await handlers.get("save-avatar-image")(sender, {
      ...avatar,
      grantId: "11111111-1111-4111-8111-111111111111",
      skipMetadataStripping: "yes",
    });
    expect(badAvatar).toMatchObject({ __coreInvokeError: true });
  });

  it.skipIf(process.platform === "win32")("rejects symbolic links from the native picker", async () => {
    const selected = path.join(root, "linked.txt");
    await symlink(path.join(root, "selected.txt"), selected);
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [selected] });
    await expect(transfer("pick", { purpose: "attachment" })).rejects.toThrow("regular file");
  });

  it("redacts production warning logs and error payloads when sensitive upload args are present", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const secretToken = "syt_super_secret_upload_token";
      sidecarInvoke.mockRejectedValueOnce(new Error(`upload failed with ${secretToken}`));
      const attachmentGrant = await transfer("begin", { purpose: "attachment", size: 0 });
      const attachmentResult = await handlers.get("upload-attachment-file")(sender, {
        ...upload,
        grantId: attachmentGrant,
        path: "/home/alice/private.pdf",
      });
      expect(attachmentResult).toMatchObject({
        __coreInvokeError: true,
        message: "Sensitive core command failed",
      });
      expect(warnSpy).toHaveBeenCalledWith("[core-invoke] upload_attachment_file failed: [REDACTED]");
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretToken);

      warnSpy.mockClear();
      sidecarInvoke.mockRejectedValueOnce(new Error(`role icon failed with ${secretToken}`));
      const iconGrant = await transfer("begin", { purpose: "role-icon", size: 0 });
      const iconResult = await handlers.get("upload-power-level-tag-icon-file")(sender, {
        clientId: "alice",
        roomId: "!room:example.org",
        mimeType: "image/png",
        grantId: iconGrant,
        path: "/home/alice/badge.png",
      });
      expect(iconResult).toMatchObject({
        __coreInvokeError: true,
        message: "Sensitive core command failed",
      });
      expect(warnSpy).toHaveBeenCalledWith(
        "[core-invoke] upload_power_level_tag_icon_file failed: [REDACTED]",
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretToken);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("retains picker grants across local preparation success/error and cleans up failed dropped grants", async () => {
    const selected = path.join(root, "prep.jpeg");
    await writeFile(selected, "jpeg-bytes");
    picker.mockResolvedValueOnce({ canceled: false, filePaths: [selected] });
    const [grant] = await transfer("pick", { purpose: "attachment" });

    // Picker grant survives prepare error AND prepare success, then is consumed by upload.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      sidecarInvoke.mockRejectedValueOnce({ kind: "Other", code: "ImageUnsupported", message: "Unsupported" });
      await expect(api.prepareAttachmentFile!({
        grantId: grant.grantId,
        file: new File(["jpeg-bytes"], "prep.jpeg", { type: "image/jpeg" }),
        mimeType: "image/jpeg",
      })).rejects.toMatchObject({ code: "ImageUnsupported" });

      sidecarInvoke.mockResolvedValueOnce({
        mime_type: "image/jpeg",
        size: 10,
        metadata_removal: { removed_count: 1, details: "Exif.Image.Make: Test", truncated: false, retained_count: 0, retained_details: "", retained_truncated: false },
      });
      const prepared = await api.prepareAttachmentFile!({
        grantId: grant.grantId,
        file: new File(["jpeg-bytes"], "prep.jpeg", { type: "image/jpeg" }),
        mimeType: "image/jpeg",
      });
      expect(prepared).toMatchObject({ mime_type: "image/jpeg", size: 10 });
      expect(prepared?.grantId).toBeUndefined();

      sidecarInvoke.mockImplementationOnce(async (_command, request) => ({
        filename: "prep.jpeg",
        size: (await readFile(request.path)).length,
      }));
      expect(await api.uploadAttachmentFile!({
        ...upload,
        grantId: grant.grantId,
        filename: "prep.jpeg",
        mimeType: "image/jpeg",
        file: new File(["jpeg-bytes"], "prep.jpeg", { type: "image/jpeg" }),
      })).toEqual({ filename: "prep.jpeg", size: 10 });
      expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);

      // Dropped file: failed prepare discards the temporary grant immediately.
      sidecarInvoke.mockRejectedValueOnce({ kind: "Other", code: "ImageUnsupported", message: "Unsupported" });
      await expect(api.prepareAttachmentFile!({
        file: new File(["bad-img"], "bad.jpeg", { type: "image/jpeg" }),
        mimeType: "image/jpeg",
      })).rejects.toMatchObject({ code: "ImageUnsupported" });
      expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);

      // Dropped file: successful prepare returns grantId and retains grant for upload reuse.
      sidecarInvoke.mockResolvedValueOnce({
        mime_type: "image/jpeg",
        size: 7,
        metadata_removal: { removed_count: 1, details: "Exif.Image.Artist: Me", truncated: false, retained_count: 0, retained_details: "", retained_truncated: false },
      });
      const droppedFile = new File(["ok-jpeg"], "ok.jpeg", { type: "image/jpeg" });
      const droppedPrepared = await api.prepareAttachmentFile!({
        file: droppedFile,
        mimeType: "image/jpeg",
      });
      expect(droppedPrepared?.grantId).toEqual(expect.any(String));

      sidecarInvoke.mockImplementationOnce(async (_command, request) => ({
        filename: "ok.jpeg",
        size: (await readFile(request.path)).length,
      }));
      expect(await api.uploadAttachmentFile!({
        ...upload,
        grantId: droppedPrepared?.grantId,
        filename: "ok.jpeg",
        mimeType: "image/jpeg",
        file: droppedFile,
      })).toEqual({ filename: "ok.jpeg", size: 7 });
      expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);

      // Abort right after stageUploadFile finishes must not invoke prepare_attachment_file and must clean up grant.
      sidecarInvoke.mockClear();
      const slowDropped = new File(["abort-me"], "abort.jpeg", { type: "image/jpeg" });
      const origInvoke = invoke.getMockImplementation();
      invoke.mockImplementation(async (channel, ...args) => {
        const res = await handlers.get(channel)(sender, ...args);
        if (channel === "upload-file-transfer" && args[0] === "append") {
          void api.cancelAttachmentUpload!("abort-prep-1");
        }
        return res;
      });
      try {
        await expect(api.prepareAttachmentFile!({
          file: slowDropped,
          mimeType: "image/jpeg",
          uploadId: "abort-prep-1",
        })).rejects.toThrow();
      } finally {
        if (origInvoke) invoke.mockImplementation(origInvoke);
      }
      expect(sidecarInvoke).not.toHaveBeenCalled();
      expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);

      // Reject untrusted sender, cross-sender grants, wrong-purpose grants, invalid uploadId/retainOnError, and pre-withFile dropped errors.
      const origHandle = handlers.get("prepare-attachment-file");
      expect(origHandle).toBeTypeOf("function");

      const savedCancel = handlers.get("cancel-attachment-upload");
      const savedUpload = handlers.get("upload-attachment-file");
      const savedPrepare = handlers.get("prepare-attachment-file");
      registerAttachmentUploadIpc({
        isDev: false,
        isTrustedIpcSender: () => false,
        sidecarInvoke,
        cancelAttachmentUpload: vi.fn(),
      });
      const untrustedPrepare = handlers.get("prepare-attachment-file");
      handlers.set("cancel-attachment-upload", savedCancel);
      handlers.set("upload-attachment-file", savedUpload);
      handlers.set("prepare-attachment-file", savedPrepare);
      await expect(
        untrustedPrepare(sender, {
          grantId: "11111111-1111-4111-8111-111111111111",
          mimeType: "image/jpeg",
        }),
      ).rejects.toThrow("Blocked IPC call from untrusted sender");

      const crossSenderGrant = await transfer("begin", { purpose: "attachment", size: 0 });
      const crossSenderRes = await origHandle({ sender: { id: 999 } }, {
        grantId: crossSenderGrant,
        mimeType: "image/jpeg",
      });
      expect(crossSenderRes).toMatchObject({ __coreInvokeError: true });
      await transfer("discard", { grantId: crossSenderGrant });

      const wrongPurposeGrant = await transfer("begin", { purpose: "avatar", size: 0 });
      const wrongPurposeRes = await origHandle(sender, {
        grantId: wrongPurposeGrant,
        mimeType: "image/jpeg",
      });
      expect(wrongPurposeRes).toMatchObject({ __coreInvokeError: true });

      for (const badArgs of [
        { grantId: "11111111-1111-4111-8111-111111111111", mimeType: "image/jpeg", retainOnError: "yes" },
        { grantId: "11111111-1111-4111-8111-111111111111", mimeType: "image/jpeg", uploadId: "" },
        { grantId: "11111111-1111-4111-8111-111111111111", mimeType: "image/jpeg", uploadId: "a".repeat(129) },
        { grantId: "11111111-1111-4111-8111-111111111111", mimeType: "image/jpeg", uploadId: 42 },
      ]) {
        const res = await origHandle(sender, badArgs);
        expect(res).toMatchObject({ __coreInvokeError: true });
      }
      expect(sidecarInvoke).not.toHaveBeenCalled();

      // Pre-withFile failure on a dropped file (e.g. empty mimeType) must still discard the freshly staged grant.
      await expect(api.prepareAttachmentFile!({
        file: new File(["bytes"], "empty-mime.jpeg", { type: "image/jpeg" }),
        mimeType: "",
      })).rejects.toThrow("Invalid attachment file request");
      expect(await readdir(path.join(root, "image-preparation", "desktop-uploads"))).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
