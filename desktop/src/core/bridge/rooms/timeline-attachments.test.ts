import { expect, it, vi } from "vitest";
import { commands } from "@/generated/bindings";
import { sendThreadFile, sendUploadedAttachment } from "./timeline";

vi.mock("@/generated/bindings", () => ({
  commands: { sendThreadFile: vi.fn(async () => ({ status: "ok", data: null })), sendUploadedAttachment: vi.fn(async () => ({ status: "ok", data: "$sent" })) },
}));

it("keeps the removed metadata report in the renderer when sending the attachment", async () => {
  const attachment = {
    filename: "photo.jpeg", mime_type: "image/jpeg", size: 512,
    url: "mxc://example.org/photo", source_json: null,
    metadata_removal: { removed_count: 1, details: "Exif.Image.Artist: PRIVATE-AUTHOR", truncated: false, retained_count: 1, retained_details: "ICC_PROFILE: PRIVATE-PROFILE", retained_truncated: false },
  };
  expect(await sendUploadedAttachment("client", "!room:example.org", attachment)).toBe("$sent");
  expect(commands.sendUploadedAttachment).toHaveBeenCalledWith("client", "!room:example.org", {
    filename: "photo.jpeg", mime_type: "image/jpeg", size: 512,
    url: "mxc://example.org/photo", source_json: null,
  }, null, null, null, []);
  expect(attachment.metadata_removal.details).toContain("PRIVATE-AUTHOR");
});

it("carries a scoped media source only through its thread command", async () => {
  const view = { clientId: "account", roomId: "!room:fixture", scope: { kind: "thread", root_event_id: "$a" } } as const;
  const media = { filename: "notes.txt", size: 4, mime_type: "text/plain", url: null, source_json: null,
    thread_file: { destination: view, url: "mxc://fixture/media", source_json: null } };
  vi.mocked(commands.sendUploadedAttachment).mockClear();
  await expect(sendUploadedAttachment(view.clientId, view.roomId, media)).rejects.toThrow("original destination");
  expect(commands.sendUploadedAttachment).not.toHaveBeenCalled();
  await sendThreadFile(view, "submission", media, null);
  expect(commands.sendThreadFile).toHaveBeenCalledWith(view, "submission", media, null);
});
