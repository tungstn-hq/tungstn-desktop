// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyText } from "./copy-text";

const mocks = vi.hoisted(() => ({ copy: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/clipboard", () => ({ writeClipboardText: mocks.copy }));
vi.mock("sonner", () => ({ toast: { error: mocks.error } }));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("CopyText settlement", () => {
  let root: Root;
  let container: HTMLDivElement;
  const render = async (text = "value") => {
    await act(async () => root.render(<CopyText text={text} copiedHoldMs={700} typeIntervalMs={40} />));
  };
  const click = async () => { await act(async () => container.querySelector("button")!.click()); };
  const label = () => container.querySelector("button")?.textContent;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it("starts the success animation only after resolution", async () => {
    const write = deferred();
    mocks.copy.mockReturnValue(write.promise);
    await render();
    await click();
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(label()).toBe("value");
    await act(async () => write.resolve());
    expect(label()).toBe("Copied");
    await act(async () => { vi.advanceTimersByTime(700); });
    expect(label()).toBe("\u00a0");
    await act(async () => { vi.advanceTimersByTime(40); });
    expect(label()).toBe("v");
  });

  it("shows a localized error and no success when rejected", async () => {
    const write = deferred();
    mocks.copy.mockReturnValue(write.promise);
    await render();
    await click();
    expect(label()).toBe("value");
    await act(async () => write.reject(new Error("private contents")));
    expect(label()).toBe("value");
    expect(mocks.error).toHaveBeenCalledWith("Could not copy to clipboard. Please try again.");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores older completions and clears prior success on repeated clicks", async () => {
    const first = deferred();
    const second = deferred();
    mocks.copy.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await render();
    await click();
    await click();
    await act(async () => first.resolve());
    expect(label()).toBe("value");
    await act(async () => second.resolve());
    expect(label()).toBe("Copied");
    mocks.copy.mockReturnValue(new Promise(() => {}));
    await click();
    expect(label()).toBe("value");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("invalidates pending writes when the value changes or the component unmounts", async () => {
    const first = deferred();
    const second = deferred();
    mocks.copy.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await render();
    await click();
    await render("new value");
    await act(async () => first.resolve());
    expect(label()).toBe("new value");
    await click();
    await act(async () => root.render(null));
    await act(async () => second.resolve());
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("cleans up success timers on unmount", async () => {
    mocks.copy.mockResolvedValue(undefined);
    await render();
    await click();
    expect(label()).toBe("Copied");
    await act(async () => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
  });
});
