import { afterEach, describe, expect, it, vi } from "vitest";
import {
  savePendingAvatar,
  type PendingAvatarEdit,
} from "./avatar-image-service";

describe("avatar image service", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the selected File and crop recipe only when save is requested", async () => {
    const saveAvatarImage = vi.fn(async () => {});
    vi.stubGlobal("window", { electronAPI: { saveAvatarImage } });
    const file = { name: "avatar.gif", type: "image/gif" } as File;
    const edit: PendingAvatarEdit = {
      crop: { positionX: 0.25, positionY: 0.75, zoom: 1.5 },
      file,
      name: "avatar.gif",
    };

    await savePendingAvatar(
      {
        kind: "space",
        clientId: "client-1",
        spaceId: "!space:example.org",
      },
      edit,
    );

    expect(saveAvatarImage).toHaveBeenCalledWith({
      crop: edit.crop,
      file: edit.file,
      target: {
        kind: "space",
        clientId: "client-1",
        spaceId: "!space:example.org",
      },
    });
  });

  it("forwards skipMetadataStripping only when explicitly requested", async () => {
    const saveAvatarImage = vi.fn(async () => {});
    vi.stubGlobal("window", { electronAPI: { saveAvatarImage } });
    const file = { name: "card.jpg", type: "image/jpeg" } as File;
    const edit: PendingAvatarEdit = {
      crop: { positionX: 0.5, positionY: 0.5, zoom: 1 },
      file,
      name: "card.jpg",
    };

    await savePendingAvatar(
      { kind: "member-card-background", clientId: "client-1" },
      edit,
      { skipMetadataStripping: true },
    );

    expect(saveAvatarImage).toHaveBeenCalledWith({
      crop: edit.crop,
      file: edit.file,
      skipMetadataStripping: true,
      target: { kind: "member-card-background", clientId: "client-1" },
    });
  });
});
