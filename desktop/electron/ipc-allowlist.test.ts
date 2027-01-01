import { describe, expect, it, vi } from "vitest";
import {
  assertAllowedCoreCommandId,
  assertKnownIpcInvokeChannel,
  assertKnownIpcListenChannel,
  isAllowedCoreCommandId,
  isKnownIpcInvokeChannel,
  isKnownIpcListenChannel,
  registerAllowedIpcHandler,
  registerAllowedIpcListener,
} from "./ipc-allowlist";

describe("IPC allowlists", () => {
  it("accepts known core command ids", () => {
    expect(isAllowedCoreCommandId("get_rooms")).toBe(true);
    expect(assertAllowedCoreCommandId("send_message")).toBe("send_message");
  });

  it("rejects unknown core command ids", () => {
    expect(isAllowedCoreCommandId("read_arbitrary_file")).toBe(false);
    expect(() => assertAllowedCoreCommandId("read_arbitrary_file")).toThrow(
      "Unknown core command: read_arbitrary_file",
    );
    expect(() => assertAllowedCoreCommandId(42)).toThrow(
      "Unknown core command: number",
    );
  });

  it("accepts known IPC invoke channels", () => {
    expect(isKnownIpcInvokeChannel("core-invoke")).toBe(true);
    expect(isKnownIpcInvokeChannel("upload-attachment-file")).toBe(true);
    expect(isKnownIpcInvokeChannel("prepare-attachment-file")).toBe(true);
    expect(isKnownIpcInvokeChannel("upload-emoticon-file")).toBe(true);
    expect(isKnownIpcInvokeChannel("upload-power-level-tag-icon-file")).toBe(true);
    expect(isKnownIpcInvokeChannel("save-avatar-image")).toBe(true);
    expect(isKnownIpcInvokeChannel("list-bundled-licenses")).toBe(true);
    expect(isKnownIpcInvokeChannel("read-bundled-license")).toBe(true);
    expect(isKnownIpcInvokeChannel("read-soundboard-audio")).toBe(true);
    expect(isKnownIpcInvokeChannel("clipboard-write-text")).toBe(true);
    expect(isKnownIpcInvokeChannel("clipboard-write-image")).toBe(true);
    expect(assertKnownIpcInvokeChannel("clipboard-write-image")).toBe("clipboard-write-image");
    expect(isKnownIpcInvokeChannel("embed-session-clear")).toBe(true);
    expect(assertKnownIpcInvokeChannel("embed-session-clear")).toBe("embed-session-clear");
    expect(isKnownIpcInvokeChannel("media-download-start")).toBe(true);
    expect(isKnownIpcInvokeChannel("media-download-cancel")).toBe(true);
    expect(isKnownIpcInvokeChannel("media-download-active-list")).toBe(true);
    expect(isKnownIpcInvokeChannel("media-download-resumable-list")).toBe(true);
    expect(assertKnownIpcInvokeChannel("media-download-resumable-list")).toBe("media-download-resumable-list");
    expect(isKnownIpcInvokeChannel("media-download-discard")).toBe(true);
    expect(assertKnownIpcInvokeChannel("media-download-discard")).toBe("media-download-discard");
    expect(isKnownIpcInvokeChannel("media-download-copy-image")).toBe(true);
    expect(assertKnownIpcInvokeChannel("media-download-copy-image")).toBe("media-download-copy-image");
    expect(isKnownIpcInvokeChannel("media-download-copy-file")).toBe(true);
    expect(assertKnownIpcInvokeChannel("media-download-copy-file")).toBe("media-download-copy-file");
    expect(isKnownIpcInvokeChannel("media-download-register-intent")).toBe(false);
    expect(assertKnownIpcInvokeChannel("list-bundled-licenses")).toBe("list-bundled-licenses");
    expect(assertKnownIpcInvokeChannel("read-bundled-license")).toBe("read-bundled-license");
    expect(assertKnownIpcInvokeChannel("read-soundboard-audio")).toBe("read-soundboard-audio");
    expect(assertKnownIpcInvokeChannel("sso-login")).toBe("sso-login");
    for (const pickerChannel of [
      "screen-share-picker-ready",
      "screen-share-picker-refresh",
      "screen-share-picker-refresh-audio",
      "screen-share-picker-confirm",
      "screen-share-picker-cancel",
      "screen-share-picker-stop",
    ]) {
      expect(isKnownIpcInvokeChannel(pickerChannel)).toBe(true);
      expect(assertKnownIpcInvokeChannel(pickerChannel)).toBe(pickerChannel);
    }
  });

  it("reserves native screen audio inventory and soundboard audio reads as private sidecar commands", () => {
    expect(isKnownIpcInvokeChannel("list-native-screen-audio-candidates")).toBe(true);
    expect(() => assertAllowedCoreCommandId("get_native_screen_audio_candidates")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("read_cached_soundboard_audio")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("set_space_banner_file")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("upload_power_level_tag_icon_file")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("prepare_attachment_file")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("create_room_emoticon_file")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("create_account_emoticon_file")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("start_media_download")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("fetch_media_range")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("list_resumable_media_downloads")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("discard_resumable_media_download")).toThrow("Unknown core command");
    expect(() => assertAllowedCoreCommandId("purge_account_download_partials")).toThrow("Unknown core command");
  });

  it("accepts known IPC listen channels", () => {
    expect(isKnownIpcListenChannel("renderer-ready")).toBe(true);
    expect(isKnownIpcListenChannel("native-video-cpu-release")).toBe(true);
    expect(isKnownIpcListenChannel("native-video-renderer-ready")).toBe(true);
    expect(isKnownIpcListenChannel("renderer-fatal")).toBe(true);
    expect(isKnownIpcListenChannel("core-command-ids")).toBe(true);
    expect(assertKnownIpcListenChannel("core-command-ids")).toBe("core-command-ids");
    expect(assertKnownIpcListenChannel("window-minimize")).toBe("window-minimize");
    expect(isKnownIpcListenChannel("media-download-start-drag")).toBe(true);
    expect(assertKnownIpcListenChannel("media-download-start-drag")).toBe("media-download-start-drag");
    expect(isKnownIpcInvokeChannel("media-download-start-drag")).toBe(false);
  });

  it("rejects unknown IPC invoke channels before registration", () => {
    const register = vi.fn();
    const listener = vi.fn();

    registerAllowedIpcHandler(register, "core-invoke", listener);
    expect(register).toHaveBeenCalledTimes(1);

    expect(() => registerAllowedIpcHandler(
      register,
      "shell-open-arbitrary",
      listener,
    )).toThrow("Unknown IPC invoke channel: shell-open-arbitrary");
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("rejects unknown IPC listen channels before registration", () => {
    const register = vi.fn();
    const listener = vi.fn();

    registerAllowedIpcListener(register, "core-command-ids", listener);
    expect(register).toHaveBeenCalledTimes(1);

    expect(() => registerAllowedIpcListener(
      register,
      "shell-open-arbitrary",
      listener,
    )).toThrow("Unknown IPC listen channel: shell-open-arbitrary");
    expect(register).toHaveBeenCalledTimes(1);
  });
});
