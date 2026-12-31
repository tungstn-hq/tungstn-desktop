// @vitest-environment happy-dom
import { act, createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as bridge from "@/core/bridge/rooms";
import { CoreCommandError } from "@/core/bridge/common";
import type { RoomUploadedAttachment } from "@/generated/bindings";
import {
  clearMediaUploadConfigCache,
  setCachedMediaUploadConfig,
} from "../../state/media-upload-config-cache";
import { clearAccountThreadFiles } from "../../state/thread-files";
import type { ThreadTarget } from "../../state/thread-reader";
import { cleanupEventTileFixture, createEventTileFixture, textEvent, type EventTileFixture } from "../messages/event-tile-test-harness";
import type { ComposerEditorHandle } from "./composer-editor-handle";
import { ThreadComposer } from "./thread-composer";
import { changeDraft, flushAllDrafts, useDraftStore } from "../../state/draft-store";

vi.mock("@/core/platform/local-drafts", () => ({ localDraftApi: () => ({
  read: async () => ({ epoch: "fixture", draft: null }), write: async () => {},
}) }));
vi.mock("@/core/bridge/preferences", () => ({ getPreference: vi.fn(async () => null) }));

vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof bridge>(), getMediaUploadConfig: vi.fn(), prepareAttachmentFile: vi.fn(), uploadAttachmentFile: vi.fn(),
  uploadAttachment: vi.fn(), sendThreadFile: vi.fn(), checkThreadSubmission: vi.fn(),
  cancelAttachmentUpload: vi.fn(), sendUploadedAttachment: vi.fn(),
}));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const a: ThreadTarget = { clientId: "alice", roomId: "!r:fixture", scope: { kind: "thread", root_event_id: "$a" }, parentGeneration: 1 };
const b: ThreadTarget = { ...a, scope: { kind: "thread", root_event_id: "$b" } };
const file = new File(["T4 bytes"], "sample.txt", { type: "text/plain" });
const uploaded: RoomUploadedAttachment = { filename: file.name, mime_type: file.type, size: file.size,
  url: null, source_json: null, thread_file: { destination: a, url: "mxc://fixture/one", source_json: null } };
const viewA = { clientId: a.clientId, roomId: a.roomId, scope: a.scope };
let fixture: EventTileFixture;
const inputRef = createRef<ComposerEditorHandle>();
const button = (name: string) => [...fixture.container.querySelectorAll("button")].find((el) =>
  el.textContent === name || el.getAttribute("aria-label") === name);
const click = async (name: string) => {
  const found = button(name);
  expect(found?.disabled, name).toBe(false);
  await act(async () => found!.click());
};
async function open(target: ThreadTarget, ready = true) {
  const root = target.scope.root_event_id;
  changeDraft(target.clientId, target.roomId, { reply: { remote_event_id: "$selected", sender_id: "@peer:fixture", sender_name: "Peer" } }, root);
  await act(async () => fixture.root.render(<ThreadComposer key={JSON.stringify(target)} target={target}
    inputRef={inputRef} emojiEntries={[]} generation={2} original={ready ? textEvent({ id: root }) : undefined} />));
}
async function choose(selected = file) {
  const input = fixture.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  expect(input?.disabled).toBe(false);
  Object.defineProperty(input, "files", { value: [selected], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await Promise.resolve();
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  clearMediaUploadConfigCache();
  fixture = createEventTileFixture();
  useDraftStore.setState({ entries: {}, roomIds: {}, submissions: {} });
  vi.mocked(bridge.getMediaUploadConfig).mockResolvedValue({ maxUploadBytes: 4096 });
  vi.mocked(bridge.prepareAttachmentFile).mockResolvedValue(null);
  vi.mocked(bridge.uploadAttachmentFile).mockResolvedValue(uploaded);
  vi.mocked(bridge.cancelAttachmentUpload).mockResolvedValue(undefined);
});
afterEach(async () => {
  await cleanupEventTileFixture(fixture);
  await flushAllDrafts();
  clearAccountThreadFiles("alice");
  clearMediaUploadConfigCache();
});

it("finishes the picked file at its captured destination after switching; B retains its own preview", async () => {
  const wait = deferred<RoomUploadedAttachment>();
  vi.mocked(bridge.uploadAttachmentFile).mockReturnValueOnce(wait.promise);
  await open(a);
  await choose();
  expect(bridge.uploadAttachmentFile).not.toHaveBeenCalled();
  await click("Send file");
  expect(document.activeElement).toBe(fixture.container.querySelector('[data-command-target="composer-input"]'));
  expect(bridge.uploadAttachmentFile).toHaveBeenCalledWith(a.clientId, a.roomId, file, file.name, file.type, expect.any(String), "$a");
  await open(b);
  await choose(new File(["B bytes"], "B.txt"));
  await act(async () => wait.resolve(uploaded));
  expect(bridge.sendThreadFile).toHaveBeenCalledExactlyOnceWith(viewA, expect.any(String), uploaded, "$selected");
  expect(fixture.container.textContent).toContain("B.txt");
  await open(a);
  expect(fixture.container.textContent).not.toContain("sample.txt");
  expect(bridge.sendUploadedAttachment).not.toHaveBeenCalled();
});

it.each(["remove", "logout"])("suppresses a deferred fallback file read after %s", async (cancel) => {
  const read = deferred<ArrayBuffer>();
  const chosen = new File(["cancel"], "cancel.txt", { type: "text/plain" });
  const readBytes = vi.fn(() => read.promise);
  Object.defineProperty(chosen, "arrayBuffer", { value: readBytes });
  vi.mocked(bridge.uploadAttachmentFile).mockResolvedValue(null);
  await open(a);
  await choose(chosen);
  await click("Send file");
  expect(readBytes).toHaveBeenCalledOnce();
  if (cancel === "remove") await click("Remove cancel.txt");
  else await act(async () => clearAccountThreadFiles(a.clientId));
  await open(b);
  await act(async () => read.resolve(new ArrayBuffer(6)));
  expect(bridge.cancelAttachmentUpload).toHaveBeenCalledOnce();
  expect(bridge.uploadAttachment).not.toHaveBeenCalled();
  expect(bridge.sendThreadFile).not.toHaveBeenCalled();
  await open(a);
  expect(fixture.container.textContent).not.toContain("cancel.txt");
});

it("keeps a rejected uploaded file in A and retries only after native fenced the earlier submission", async () => {
  vi.mocked(bridge.sendThreadFile).mockRejectedValueOnce(new Error("unavailable root"));
  vi.mocked(bridge.checkThreadSubmission).mockResolvedValue("unsent");
  await open(a);
  await choose();
  await click("Send file");
  expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain("original thread");
  const first = vi.mocked(bridge.sendThreadFile).mock.calls[0]!;
  expect(bridge.checkThreadSubmission).toHaveBeenCalledExactlyOnceWith(viewA, first[1]);
  await open(b);
  expect(button("Retry sample.txt")).toBeUndefined();
  await open(a, false);
  expect(fixture.container.textContent).toContain("unavailable");
  expect(button("Retry sample.txt")).toBeUndefined();
  await open(a);
  await click("Retry sample.txt");
  expect(bridge.uploadAttachmentFile).toHaveBeenCalledOnce();
  const retry = vi.mocked(bridge.sendThreadFile).mock.calls[1]!;
  expect(retry).toEqual([viewA, expect.any(String), uploaded, "$selected"]);
  expect(retry[1]).not.toBe(first[1]);
  expect(bridge.sendUploadedAttachment).not.toHaveBeenCalled();
});

it("checks an unconfirmed admission without submitting the file again", async () => {
  vi.mocked(bridge.sendThreadFile).mockRejectedValueOnce(new Error("lost IPC response"));
  vi.mocked(bridge.checkThreadSubmission).mockRejectedValueOnce(new Error("unreachable")).mockResolvedValueOnce("accepted");
  await open(a);
  await choose();
  await click("Send file");
  await open(b);
  await open(a);
  expect(button("Send file")).toBeUndefined();
  expect(button("Remove sample.txt")?.disabled).toBe(true);
  await click("Check delivery");
  expect(bridge.checkThreadSubmission).toHaveBeenCalledTimes(2);
  expect(bridge.sendThreadFile).toHaveBeenCalledOnce();
  expect(bridge.uploadAttachmentFile).toHaveBeenCalledOnce();
  expect(fixture.container.textContent).not.toContain(file.name);
});

it.each([
  { name: "photo.png", mime: "image/png", expectsPreview: true },
  { name: "clip.ogg", mime: "audio/ogg", expectsPreview: false },
  { name: "video.mp4", mime: "video/mp4", expectsPreview: false },
])("previews, uploads, and sends $mime attachments in a thread", async ({ name, mime, expectsPreview }) => {
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thread-preview");
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    const mediaFile = new File(["media bytes"], name, { type: mime });
    const uploadedMedia: RoomUploadedAttachment = {
      filename: name,
      mime_type: mime,
      size: mediaFile.size,
      url: null,
      source_json: null,
      thread_file: { destination: a, url: `mxc://fixture/${name}`, source_json: null },
    };
    vi.mocked(bridge.uploadAttachmentFile).mockResolvedValueOnce(uploadedMedia);

    await open(a);
    const input = fixture.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.accept).toBe("");
    await choose(mediaFile);

    expect(fixture.container.querySelector('[role="alert"]')).toBeNull();
    if (expectsPreview) {
      expect(createUrl).toHaveBeenCalledWith(mediaFile);
      expect(fixture.container.querySelector<HTMLImageElement>('img[src="blob:thread-preview"]')).not.toBeNull();
    } else {
      expect(createUrl).not.toHaveBeenCalled();
    }

    await click("Send file");

    expect(bridge.uploadAttachmentFile).toHaveBeenCalledWith(
      a.clientId,
      a.roomId,
      mediaFile,
      name,
      mime,
      expect.any(String),
      "$a",
    );
    expect(bridge.sendThreadFile).toHaveBeenCalledExactlyOnceWith(viewA, expect.any(String), uploadedMedia, "$selected");
    expect(bridge.sendUploadedAttachment).not.toHaveBeenCalled();
    if (expectsPreview) {
      expect(revokeUrl).toHaveBeenCalledWith("blob:thread-preview");
    }
  } finally {
    createUrl.mockRestore();
    revokeUrl.mockRestore();
  }
});

it("offers Send anyway when image metadata stripping fails in a thread and retries with skipMetadataStripping", async () => {
  const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thread-image");
  const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    const imageFile = new File(["image bytes"], "shot.png", { type: "image/png" });
    const uploadedImage: RoomUploadedAttachment = {
      filename: "shot.png",
      mime_type: "image/png",
      size: imageFile.size,
      url: null,
      source_json: null,
      thread_file: { destination: a, url: "mxc://fixture/shot", source_json: null },
    };
    vi.mocked(bridge.uploadAttachmentFile)
      .mockRejectedValueOnce(new CoreCommandError({
        kind: "Other",
        code: "ImagePreparationFailed",
        message: "Metadata stripping failed",
        httpStatusCode: null,
        matrixErrorCode: null,
        retryAfterMs: null,
      }))
      .mockResolvedValueOnce(uploadedImage);

    await open(a);
    await choose(imageFile);
    await click("Send file");

    expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain("Image metadata could not be removed");
    await click("Send shot.png anyway without removing metadata");

    expect(bridge.uploadAttachmentFile).toHaveBeenNthCalledWith(
      2,
      a.clientId,
      a.roomId,
      imageFile,
      "shot.png",
      "image/png",
      expect.any(String),
      "$a",
      { skipMetadataStripping: true },
    );
    expect(bridge.sendThreadFile).toHaveBeenCalledExactlyOnceWith(viewA, expect.any(String), uploadedImage, "$selected");
    expect(revokeUrl).toHaveBeenCalledWith("blob:thread-image");
  } finally {
    createUrl.mockRestore();
    revokeUrl.mockRestore();
  }
});

it("displays live streaming upload progress in the thread staging tray and disappears once sent", async () => {
  const listeners = new Set<(event: unknown) => void>();
  Object.defineProperty(window, "electronAPI", {
    value: {
      onCoreEvent: (callback: (event: unknown) => void) => {
        listeners.add(callback);
        return () => { listeners.delete(callback); };
      },
    },
    configurable: true,
    writable: true,
  });

  const wait = deferred<RoomUploadedAttachment>();
  let capturedUploadId = "";
  vi.mocked(bridge.uploadAttachmentFile).mockImplementationOnce((
    _clientId,
    _roomId,
    _file,
    _filename,
    _mimeType,
    uploadId,
  ) => {
    capturedUploadId = uploadId ?? "";
    return wait.promise;
  });

  try {
    await open(a);
    await choose();
    expect(fixture.container.querySelector('[role="progressbar"]')).toBeNull();

    await click("Send file");
    expect(capturedUploadId).not.toBe("");
    expect(fixture.container.querySelector('[role="progressbar"]')).not.toBeNull();

    await act(async () => {
      for (const listener of listeners) {
        listener({
          domain: "AttachmentUploadProgress",
          payload: {
            progress: {
              uploadId: capturedUploadId,
              phase: "uploading",
              bytesSent: 512,
              totalBytes: 1024,
            },
          },
        });
      }
    });
    expect(fixture.container.textContent).toContain("Uploading");
    expect(fixture.container.textContent).toContain("50%");
    expect(fixture.container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("50");

    await act(async () => wait.resolve(uploaded));
    expect(fixture.container.textContent).not.toContain("sample.txt");
    expect(fixture.container.querySelector('[role="progressbar"]')).toBeNull();
  } finally {
    Reflect.deleteProperty(window, "electronAPI");
  }
});

it("proceeds to upload in a thread when uncached media config fails and surfaces MatrixTooLarge as non-retryable", async () => {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const pickUploadFiles = vi.fn().mockResolvedValue([
    {
      grantId: "thread-grant-413",
      filename: "large.bin",
      mimeType: "application/octet-stream",
      size: 64,
    },
  ]);
  const discardUploadFile = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, "electronAPI", {
    value: { pickUploadFiles, discardUploadFile },
    configurable: true,
    writable: true,
  });
  vi.mocked(bridge.getMediaUploadConfig).mockRejectedValue(new Error("503"));
  vi.mocked(bridge.uploadAttachmentFile).mockRejectedValueOnce(new CoreCommandError({
    kind: "MatrixApi",
    code: "MatrixTooLarge",
    message: "Upload rejected: 413 M_TOO_LARGE",
    httpStatusCode: 413,
    matrixErrorCode: "M_TOO_LARGE",
    retryAfterMs: null,
  }));

  try {
    await open(a);
    const input = fixture.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    await act(async () => {
      input.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await click("Send file");

    expect(bridge.uploadAttachmentFile).toHaveBeenCalledOnce();
    expect(fixture.container.textContent).toContain("Too large");
    expect(fixture.container.textContent).toContain("Upload rejected: 413 M_TOO_LARGE");
    expect(button("Retry large.bin")).toBeUndefined();
    expect(discardUploadFile).toHaveBeenCalledWith("thread-grant-413");
    expect(bridge.sendThreadFile).not.toHaveBeenCalled();
  } finally {
    Reflect.deleteProperty(window, "electronAPI");
    warnSpy.mockRestore();
  }
});

it("uses only the active client's cached upload limit in a thread when media config lookup fails", async () => {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.mocked(bridge.getMediaUploadConfig).mockRejectedValue(new Error("500"));

  try {
    // Another client's tight limit must not block alice.
    setCachedMediaUploadConfig("bob", { maxUploadBytes: 2 });
    await open(a);
    await choose(new File(["hello from alice"], "alice-ok.txt", { type: "text/plain" }));
    await click("Send file");
    expect(bridge.uploadAttachmentFile).toHaveBeenCalledOnce();
    expect(bridge.sendThreadFile).toHaveBeenCalledOnce();

    // Alice's own cached limit blocks oversized files upfront when config lookup fails.
    setCachedMediaUploadConfig("alice", { maxUploadBytes: 4 });
    await choose(new File(["too large for alice"], "alice-big.txt", { type: "text/plain" }));
    await click("Send file");
    expect(bridge.uploadAttachmentFile).toHaveBeenCalledOnce();
    expect(fixture.container.textContent).toContain("Too large");
    expect(button("Retry alice-big.txt")).toBeUndefined();
  } finally {
    warnSpy.mockRestore();
  }
});

it("prepares thread image metadata on select and lets the user review or bypass before sending", async () => {
  vi.mocked(bridge.prepareAttachmentFile).mockResolvedValueOnce({
    mime_type: "image/jpeg",
    size: 8,
    metadata_removal: {
      removed_count: 1,
      details: "Exif.Image.Make: Apple",
      truncated: false,
      retained_count: 1,
      retained_details: "JPEG.ICC_PROFILE (1/1): 536 bytes (hex)",
      retained_truncated: false,
    },
  });
  await open(a);
  const img = new File(["jpg-data"], "photo.jpeg", { type: "image/jpeg" });
  await choose(img);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  expect(bridge.prepareAttachmentFile).toHaveBeenCalledTimes(1);
  expect(bridge.uploadAttachmentFile).not.toHaveBeenCalled();
  expect(fixture.container.textContent).toContain("Review before sending");
  expect(fixture.container.textContent).toContain("Review metadata");

  await click("Remove photo.jpeg");

  vi.mocked(bridge.prepareAttachmentFile)
    .mockRejectedValueOnce(new CoreCommandError({
      kind: "Other",
      code: "ImageUnsupported",
      message: "Unsupported",
      httpStatusCode: null,
      matrixErrorCode: null,
      retryAfterMs: null,
    }))
    .mockRejectedValueOnce(new CoreCommandError({
      kind: "Other",
      code: "ImageUnsupported",
      message: "Unsupported",
      httpStatusCode: null,
      matrixErrorCode: null,
      retryAfterMs: null,
    }));
  const badImg = new File(["heic-data"], "photo.heic", { type: "image/heic" });
  await choose(badImg);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  expect(bridge.uploadAttachmentFile).not.toHaveBeenCalled();
  await click("Retry photo.heic");
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(bridge.prepareAttachmentFile).toHaveBeenCalledTimes(3);
  expect(bridge.uploadAttachmentFile).not.toHaveBeenCalled();

  await click("Send photo.heic anyway without removing metadata");
  expect(bridge.uploadAttachmentFile).not.toHaveBeenCalled();
  expect(fixture.container.textContent).toContain("Metadata not removed");

  await click("Send file");
  expect(bridge.uploadAttachmentFile).toHaveBeenCalledWith(
    a.clientId,
    a.roomId,
    badImg,
    badImg.name,
    badImg.type,
    expect.any(String),
    "$a",
    { skipMetadataStripping: true },
  );
  expect(bridge.sendThreadFile).toHaveBeenCalledOnce();
});
