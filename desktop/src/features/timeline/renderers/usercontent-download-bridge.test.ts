// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import usercontentHtml from "../../../../public/usercontent/index.html?raw";

function installUsercontentBridge(token: string): void {
  window.history.replaceState(null, "", `/usercontent/index.html#${encodeURIComponent(token)}`);
  document.body.replaceChildren();

  const script = usercontentHtml.match(/<script>([\s\S]*)<\/script>/)?.[1];
  expect(script).toEqual(expect.any(String));
  if (!script) throw new Error("usercontent download bridge script was not found");
  window.eval(script);
}

function postMessageToBridge(data: unknown, source?: MessageEventSource | null): void {
  const init: MessageEventInit = { data };
  if (source !== undefined) init.source = source;
  window.dispatchEvent(new MessageEvent("message", init));
}

describe("usercontent download bridge", () => {
  let originalCreateObjectUrl: typeof URL.createObjectURL | undefined;
  let originalRevokeObjectUrl: typeof URL.revokeObjectURL | undefined;

  beforeEach(() => {
    originalCreateObjectUrl = URL.createObjectURL;
    originalRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:download");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    if (originalCreateObjectUrl) {
      URL.createObjectURL = originalCreateObjectUrl;
    } else {
      delete (URL as { createObjectURL?: typeof URL.createObjectURL }).createObjectURL;
    }
    if (originalRevokeObjectUrl) {
      URL.revokeObjectURL = originalRevokeObjectUrl;
    } else {
      delete (URL as { revokeObjectURL?: typeof URL.revokeObjectURL }).revokeObjectURL;
    }
  });

  it("accepts only parent messages with the expected token and valid download payload", () => {
    const token = "download-token-1";
    const blob = new Blob(["file bytes"], { type: "text/plain" });
    installUsercontentBridge(token);

    postMessageToBridge({ token, blob, download: "file.txt", auto: false });
    postMessageToBridge({ token: "wrong", blob, download: "file.txt", auto: false }, window);
    postMessageToBridge({ token, blob: "not a blob", download: "file.txt", auto: false }, window);
    postMessageToBridge({ token, blob, download: "../file.txt", auto: false }, window);

    expect(document.querySelector("a")).toBeNull();

    postMessageToBridge({
      token,
      auto: false,
      blob,
      download: "file.txt",
      textContent: "File label",
    }, window);

    const anchor = document.querySelector<HTMLAnchorElement>("a");
    expect(anchor?.download).toBe("file.txt");
    expect(anchor?.href).toBe("blob:download");
    expect(anchor?.textContent).toBe("File label");
  });

  it("revokes the previous object URL before replacing the download anchor", () => {
    const token = "download-token-2";
    const createObjectUrl = vi.mocked(URL.createObjectURL);
    createObjectUrl.mockReturnValueOnce("blob:first");
    createObjectUrl.mockReturnValueOnce("blob:second");
    installUsercontentBridge(token);

    postMessageToBridge({
      token,
      auto: false,
      blob: new Blob(["one"]),
      download: "one.txt",
    }, window);
    postMessageToBridge({
      token,
      auto: false,
      blob: new Blob(["two"]),
      download: "two.txt",
    }, window);

    const anchors = document.querySelectorAll<HTMLAnchorElement>("a");
    expect(anchors).toHaveLength(1);
    expect(anchors[0]?.download).toBe("two.txt");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:first");
  });
});
