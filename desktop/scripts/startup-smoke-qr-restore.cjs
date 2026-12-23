const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");

// Exercise the native macOS window transitions with the production renderer and
// QR service. Only the sidecar's retained list and its temporary outage are synthetic.
async function checkQrWindowRestore(windowService, attempts, listFault) {
  const window = windowService.getMainWindow();
  const page = window.webContents;
  const evaluate = (source) => page.executeJavaScript(source);
  const failure = "Unfinished QR sign-ins could not be checked";
  const review = "Review result";
  const id = "00000000-0000-4000-8000-000000999999";
  const outcome = {
    result: { Ok: { SsoCleanupFailed: { user_id: "@smoke:example.invalid", device_id: "RESTORE-SMOKE" } } },
    local_cleanup_pending: true, sync_started: false,
  };
  const button = (label) => `[...document.querySelectorAll("button")].find(b => b.textContent === ${JSON.stringify(label)})`;
  async function waitFor(description, predicate) {
    const deadline = Date.now() + 7_000;
    do {
      if (await predicate()) return;
      await delay(25);
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${description}`);
  }
  const nativeEvents = [];
  const listeners = ["close", "hide", "show", "minimize", "restore", "focus", "blur"]
    .map((event) => {
      const listener = () => nativeEvents.push(event);
      window.on(event, listener);
      return [event, listener];
    });
  await evaluate(`(() => {
    const trace = window.qrRestoreTrace = { visibility: [], checkFailed: false };
    trace.onVisibility = () => trace.visibility.push(document.visibilityState);
    document.addEventListener("visibilitychange", trace.onVisibility);
    trace.observer = new MutationObserver(() => {
      if (document.body.textContent.includes(${JSON.stringify(failure)})) trace.checkFailed = true;
    });
    trace.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  })()`);

  try {
    for (const retained of [false, true]) {
      for (const transition of ["tray", "minimize"]) {
        nativeEvents.length = 0;
        await evaluate("window.qrRestoreTrace.visibility.length = 0; window.qrRestoreTrace.checkFailed = false");
        if (transition === "tray") window.close();
        else window.minimize();
        await waitFor("hidden renderer", () =>
          (transition === "tray" ? !window.isVisible() : window.isMinimized()) &&
          evaluate("document.visibilityState === 'hidden'"));
        if (retained) attempts.set(id, { stage: "finished", outcome });
        // Hold the first restore check open until the window is visible and
        // focused. This gives the same failure to both native event sequences.
        let checked = false;
        let failedBeforeSidecar = false;
        const release = Promise.withResolvers();
        listFault.onFailure = () => { if (!checked) failedBeforeSidecar = true; };
        listFault.reject = async () => {
          checked = true;
          await release.promise;
          throw new Error("Synthetic sidecar unavailable");
        };
        windowService.showMainWindow();
        try {
          await waitFor("visible, focused renderer", () => window.isVisible() && !window.isMinimized() &&
            evaluate("document.visibilityState === 'visible' && document.hasFocus()"));
          await waitFor("QR list on restore", () => checked || failedBeforeSidecar);
        } finally {
          listFault.reject = null;
          release.resolve();
        }
        if (retained) {
          await waitFor("retained cleanup result after recovery", () => evaluate(`Boolean(${button(review)})`));
          await evaluate(`${button(review)}.click()`);
          await waitFor("retained device details", () => evaluate(`document.querySelector('[role="dialog"]')?.textContent.includes("RESTORE-SMOKE")`));
          await evaluate(`${button("I've reviewed this result")}.click()`);
          await waitFor("acknowledged cleanup", () => !attempts.has(id));
        } else {
          // A mutation observer records even a notice that disappears on a retry.
          await delay(200);
        }
        const trace = await evaluate("({ visibility: window.qrRestoreTrace.visibility, checkFailed: window.qrRestoreTrace.checkFailed })");
        console.log("[startup-smoke] qr-restore", JSON.stringify({
          transition, retained, nativeEvents, ...trace,
          failure: checked ? "sidecar-unavailable" : "rejected-before-sidecar",
        }));
        assert(nativeEvents.includes(transition === "tray" ? "close" : "minimize"));
        assert(trace.visibility.includes("hidden") && trace.visibility.includes("visible"));
        if (!retained) assert.equal(trace.checkFailed, false, `Empty QR account displayed a cleanup error on ${transition}`);
      }
    }
  } finally {
    listFault.reject = null;
    listFault.onFailure = null;
    for (const [event, listener] of listeners) window.removeListener(event, listener);
    await evaluate(`window.qrRestoreTrace.observer.disconnect();
      document.removeEventListener("visibilitychange", window.qrRestoreTrace.onVisibility);
      delete window.qrRestoreTrace`);
  }
}

module.exports = { checkQrWindowRestore };
