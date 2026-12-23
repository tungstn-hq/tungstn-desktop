// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCopiedSystemShortcutSnippet } from "./use-copied-system-shortcut-snippet";

const mocks = vi.hoisted(() => ({ copy: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/clipboard", () => ({ writeClipboardText: mocks.copy }));
vi.mock("sonner", () => ({ toast: { error: mocks.error } }));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("shortcut copy feedback", () => {
  let root: Root;
  let container: HTMLDivElement;
  let hook: ReturnType<typeof useCopiedSystemShortcutSnippet>;
  function Harness() {
    hook = useCopiedSystemShortcutSnippet();
    return <output>{hook.copiedSnippet ?? "idle"}</output>;
  }
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    container = document.createElement("div");
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
  });

  it("normalizes text and waits for success before starting feedback", async () => {
    const write = deferred();
    mocks.copy.mockReturnValue(write.promise);
    await act(async () => hook.copySnippet("hyprland-global", "  first\n    second  \n"));
    expect(mocks.copy).toHaveBeenCalledWith("first\nsecond");
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(container.textContent).toBe("idle");
    await act(async () => write.resolve());
    expect(container.textContent).toBe("hyprland-global");
    await act(async () => { vi.advanceTimersByTime(1600); });
    expect(container.textContent).toBe("idle");
  });

  it("reports failure without success", async () => {
    const write = deferred();
    mocks.copy.mockReturnValue(write.promise);
    await act(async () => hook.copySnippet("hyprland-global", "value"));
    await act(async () => write.reject(new Error("private contents")));
    expect(container.textContent).toBe("idle");
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith("Could not copy to clipboard. Please try again.");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps feedback tied to the latest snippet", async () => {
    const first = deferred();
    const second = deferred();
    mocks.copy.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await act(async () => hook.copySnippet("hyprland-global", "first"));
    await act(async () => hook.copySnippet("hyprland-lua-global", "second"));
    await act(async () => second.resolve());
    expect(container.textContent).toBe("hyprland-lua-global");
    await act(async () => first.resolve());
    expect(container.textContent).toBe("hyprland-lua-global");
    await act(async () => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["resolve", "reject"] as const)("ignores a pending %s after unmount", async (outcome) => {
    const write = deferred();
    mocks.copy.mockReturnValue(write.promise);
    await act(async () => hook.copySnippet("hyprland-global", "value"));
    await act(async () => root.render(null));
    await act(async () => {
      if (outcome === "resolve") write.resolve();
      else write.reject(new Error("failed"));
    });
    expect(mocks.error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not copy empty snippets", async () => {
    await act(async () => hook.copySnippet("hyprland-global", "  \n "));
    expect(mocks.copy).not.toHaveBeenCalled();
  });
});
