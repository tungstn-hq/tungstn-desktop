// Run with Electron and the tungstn-node test executable. The Rust fixture owns both
// synthetic accounts, their SQLite stores, and the independent wiremock request log.
const { app, BrowserWindow } = require("electron");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { registerCoreCommandIpc } = require("../electron-dist/core-command-ipc.js");
const { registerLocalDraftIpc } = require("../electron-dist/local-draft-ipc.js");
const { registerNavigationClickIpc } = require("../electron-dist/navigation-click-ipc.js");
const { createAppSenderValidator, DEV_APP_URL } = require("../electron-dist/security.js");
const { registerWindowControlIpc } = require("../electron-dist/window-controls.js");

const profile = mkdtempSync(path.join(tmpdir(), "tungstn-space-rail-"));
app.setPath("userData", profile);
// Wait for the native test process to close its stores before exiting Electron.
app.on("window-all-closed", () => {});
app.on("quit", () => rmSync(profile, { recursive: true, force: true }));
const desktop = path.resolve(__dirname, "..");
const scenario = process.env.TUNGSTN_RAIL_SCENARIO ?? "warm";
const baseline = process.env.TUNGSTN_RAIL_BASELINE === "1";
const branchCommands = new Set(["open_space_branch", "paginate_space_branch", "reset_space_branch"]);
const turns = [];
let busy = 0;
let win;

function fixture() {
  assert(process.env.TUNGSTN_RAIL_TEST_BIN, "Set TUNGSTN_RAIL_TEST_BIN to the node crate's compiled test executable");
  const child = spawn(process.env.TUNGSTN_RAIL_TEST_BIN, ["electron_space_rail_fixture", "--ignored", "--nocapture"], {
    stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, RUST_LOG: "error" },
  });
  const pending = new Map();
  let serial = 0;
  const ready = Promise.withResolvers();
  const exit = once(child, "exit");
  const fail = (error) => {
    ready.reject(error);
    for (const resolver of pending.values()) resolver.reject(error);
    pending.clear();
  };
  child.on("error", fail);
  child.on("exit", (code) => fail(new Error(`Native fixture exited (${code})`)));
  createInterface({ input: child.stdout }).on("line", line => {
    const index = line.indexOf("RAIL {");
    if (index < 0) return;
    const message = JSON.parse(line.slice(index + 5));
    if (message.ready) return ready.resolve();
    if (message.type === "event") {
      if (win && !win.isDestroyed()) win.webContents.send("core-event", message.payload);
      return;
    }
    const result = pending.get(message.id);
    pending.delete(message.id);
    if (message.err) result.reject(message.err);
    else result.resolve(message.ok);
  });
  return {
    ready: ready.promise,
    invoke(command, args = {}) {
      const id = String(++serial);
      const result = Promise.withResolvers();
      pending.set(id, result);
      child.stdin.write(JSON.stringify({ id, command, args }) + "\n");
      return result.promise;
    },
    async close() {
      child.stdin.end();
      const [code] = await exit;
      assert.equal(code, 0);
    },
  };
}

async function qualify(native) {
  const renderer = path.join(desktop, "dist/index.html");
  const dev = process.env.TUNGSTN_RAIL_DEV_RENDERER === "1";
  win = new BrowserWindow({
    width: 1280, height: 900, show: false,
    webPreferences: { preload: path.join(desktop, "electron-dist/preload.js"), contextIsolation: true, sandbox: true, backgroundThrottling: false },
  });
  const trusted = createAppSenderValidator(() => win, { appFilePath: renderer, isDev: dev });
  registerCoreCommandIpc({
    isDev: false, isTrustedIpcSender: trusted, onLogout() {},
    qrLoginInvoke: (_, command, args) => native.invoke(command, args),
    sidecarInvoke: async (command, args) => {
      if (!branchCommands.has(command)) return native.invoke(command, args);
      turns.push([command, args.spaceId ?? args.branchId]);
      busy++;
      try { return await native.invoke(command, args); } finally { busy--; }
    },
  });
  registerLocalDraftIpc(trusted);
  registerNavigationClickIpc(() => win, trusted);
  registerWindowControlIpc({ isTrustedIpcSender: trusted, getMainWindow: () => win });
  const account = "rail@localhost";
  const view = scenario === "contents" ? { kind: "space", spaceId: "!atlas:localhost" }
    : { kind: "room", roomId: "!conversation:localhost", context: { spaceId: null, otherRooms: true } };
  const page = win.webContents;
  await win.loadURL("about:blank");
  page.debugger.attach("1.3");
  await page.debugger.sendCommand("Page.enable");
  const legacyOrder = ["!beacon:localhost", "!solo:localhost", "!atlas:localhost"];
  const orderCache = JSON.stringify({ state: { spaceOrderByAccount: { [account]: legacyOrder } }, version: 0 });
  await page.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: `
    localStorage.setItem("tungstn.active_client_id", ${JSON.stringify(account)});
    localStorage.setItem("tungstn-navigation-v1", ${JSON.stringify(JSON.stringify({ version: 1, views: { [account]: view } }))});
    ${scenario === "badges" ? `localStorage.setItem("room-order-cache", ${JSON.stringify(orderCache)});` : ""}
  ` });
  if (scenario === "500" || scenario === "offline") await native.invoke("fixture_fault", { status: 500, count: 100 });
  if (scenario === "429") await native.invoke("fixture_fault", { status: 429, count: 1 });
  const rows = '[role="treeitem"]';
  const group = '[data-slot="space-rail-folder-trigger"]';
  const button = (label) => `button[aria-label="${label}"]:not([inert] *)`;
  const evaluate = code => page.executeJavaScript(code);
  const has = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const waitFor = async (description, expression) => {
    const deadline = performance.now() + 65000;
    while (performance.now() < deadline) {
      if (await evaluate(`Boolean(${expression})`)) return;
      await delay(16);
    }
    throw new Error(`Timed out at ${description}: ${(await evaluate("document.body.innerText")).slice(-1800)}; branch calls ${JSON.stringify(turns)}`);
  };
  const click = async selector => {
    await waitFor(selector, has(selector));
    await evaluate(`${has(selector)}.click()`);
  };
  const textButton = label => `[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(label)})`;
  const groupData = `Object.fromEntries([...document.querySelectorAll('${group}')].map(el =>
    [el.getAttribute('aria-label'), [...el.querySelectorAll('[data-space-id]')].map(child => child.dataset.spaceId.split(':')[0].slice(1))]))`;
  const groups = () => evaluate(groupData);
  const expected = { Atlas: ["atlas", "studio", "shared"], Beacon: ["beacon", "shared", "studio"] };
  const metrics = {};
  let previousWire = 0, previousCalls = 0;
  async function measure(phase, ms) {
    while (busy) await delay(20);
    const allWire = await native.invoke("fixture_wire");
    const calls = turns.slice(previousCalls);
    const wire = allWire.slice(previousWire);
    previousCalls = turns.length;
    previousWire = allWire.length;
    metrics[phase] = { ms: Math.round(ms), calls, wire };
    return { calls, wire };
  }
  const started = performance.now();
  if (dev) await win.loadURL(DEV_APP_URL);
  else await win.loadFile(renderer);
  const failedRail = baseline && ["500", "offline"].includes(scenario);
  const visibleGroups = failedRail ? null
    : waitFor("both folders", `document.querySelectorAll('${group}').length === 2`)
      .then(() => Math.round(performance.now() - started));
  const restoredPage = scenario === "contents"
    ? waitFor("restored Contents", has(rows)).then(() => Math.round(performance.now() - started)) : null;
  await waitFor("usable sidebar", has(button("Atlas")));
  const usableMs = performance.now() - started;
  if (scenario !== "contents") {
    await waitFor("restored conversation", has('[data-room-header="!conversation:localhost"]'));
  }
  if (scenario === "cold" && !baseline) {
    assert.deepEqual(await groups(), {});
    for (const name of ["Atlas", "Beacon", "Solo", "Studio", "Shared"]) {
      assert(await evaluate(`Boolean(${has(button(name))})`), `${name} is available before sync`);
    }
    const initial = await evaluate("window.electronAPI.coreCommands.get_space_rail_snapshot({clientId:'rail@localhost'})");
    assert.equal(initial.provisional_parents.length, 5);
    const flat = await measure("cold/flat", performance.now() - started);
    assert.deepEqual(flat, { calls: [], wire: [] });
    await native.invoke("fixture_sync");
  }
  const groupedMs = await visibleGroups;
  if (groupedMs !== null) {
    assert.deepEqual(await groups(), expected);
  }
  const restoredPageMs = await restoredPage;
  const launch = await measure("launch", performance.now() - started);
  metrics.launch.settledMs = Math.round(performance.now() - started);
  if (groupedMs !== null) metrics.launch.groupedMs = groupedMs;
  if (restoredPageMs !== null) metrics.launch.firstPageMs = restoredPageMs;
  if (baseline) {
    const parents = ["Atlas", "Beacon", "Shared", "Solo", "Studio"];
    const opens = launch.calls.filter(([command]) => command === "open_space_branch").map(([, id]) => id).sort();
    assert.deepEqual(opens, parents.map(name => `!${name.toLowerCase()}:localhost`));
    const expectedStatus = failedRail ? 500 : 200;
    for (const parent of parents) {
      assert(launch.wire.some(([name, page, status]) => name === parent && page === 1 && status === expectedStatus));
    }
    if (!failedRail) {
      assert.deepEqual(launch.calls.filter(([command]) => command === "paginate_space_branch"), [["paginate_space_branch", "!atlas:localhost"]]);
      assert.deepEqual(launch.wire.filter(([, page]) => page === 2), [["Atlas", 2, 200]]);
    }
  } else if (scenario === "contents") assert.deepEqual(launch, {
    calls: [["open_space_branch", "!atlas:localhost"]], wire: [["Atlas", 1, 200]],
  });
  else assert.deepEqual(launch, { calls: [], wire: [] });
  if (scenario === "badges") {
    const snapshot = () => native.invoke("get_space_rail_snapshot", { clientId: account });
    const before = await snapshot();
    assert.deepEqual(before.groups.map(({ parent }) => parent.space_id), legacyOrder);
    const start = performance.now();
    await native.invoke("fixture_sync", "message");
    // Workshop belongs to Studio, which is visible in both collapsed folders.
    for (const name of ["Atlas", "Beacon"]) {
      const badge = `${group}[aria-label="${name}"] [data-slot="rail-notification-badge"]`;
      await waitFor(`${name} highlight`, `${has(badge)}?.textContent.trim() === "1"`);
    }
    const after = await snapshot();
    assert.equal(after.generation, before.generation);
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.groups, before.groups);
    assert(after.badge_snapshot.revision > before.badge_snapshot.revision);
    assert.deepEqual(after.badge_snapshot.badges.spaces["!studio:localhost"], { unread: 1, highlights: 1 });
    assert.deepEqual(await measure("message", performance.now() - start), { calls: [], wire: [] });
    await evaluate(`(() => {
      let missed = false;
      const off = window.electronAPI.onCoreEvent(event => {
        if (event.domain === "ResyncNeeded") missed = true;
        if (missed && event.domain === "SpaceRailUpdated" && event.payload.client_id === ${JSON.stringify(account)}) {
          window.replayedSpaceRail = event.payload;
          off();
        }
      });
    })()`);
    await native.invoke("fixture_resync");
    await waitFor("full rail replay after event loss", "window.replayedSpaceRail");
    assert.deepEqual(await evaluate("window.replayedSpaceRail"), after);
    return { usableMs: Math.round(usableMs), metrics };
  }
  if (!failedRail && scenario !== "contents") {
    const start = performance.now();
    await click(`${group}[aria-label="Atlas"]`);
    await waitFor("expanded folder", has('[data-slot="space-rail-folder"][data-state="expanded"]'));
    assert.deepEqual(await measure("folder", performance.now() - start), { calls: [], wire: [] });
  }
  if (scenario === "disconnected" || scenario === "offline") return { usableMs: Math.round(usableMs), metrics };
  if (scenario === "switch") {
    const start = performance.now();
    await click(button("Settings"));
    await waitFor("account switcher", textButton("Switch"));
    await evaluate(`${textButton("Switch")}.click()`);
    await waitFor("active second account", "localStorage.getItem('tungstn.active_client_id') === 'second@localhost'");
    // The settings screen fills the window. Escape returns to the workspace.
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))");
    await waitFor("second workspace", has(button("Second workspace")));
    assert.deepEqual(await groups(), {});
    const switched = await measure("switch", performance.now() - start);
    if (!baseline) assert.deepEqual(switched, { calls: [], wire: [] });
    return { usableMs: Math.round(usableMs), metrics };
  }
  if (scenario === "warm" && !baseline) {
    const edits = performance.now();
    for (const [event, atlas, beacon] of [
      ["reorder", ["atlas", "shared", "studio"], expected.Beacon],
      ["unlink", ["atlas", "shared", "studio"], ["beacon", "shared"]],
      ["leave", ["atlas", "shared"], ["beacon", "shared"]],
      ["rejoin", expected.Atlas, expected.Beacon],
    ]) {
      await native.invoke("fixture_sync", event);
      for (const [parent, ids] of Object.entries({ Atlas: atlas, Beacon: beacon })) {
        await waitFor(`${event} in ${parent}`, `JSON.stringify((${groupData})[${JSON.stringify(parent)}]) === ${JSON.stringify(JSON.stringify(ids))}`);
      }
    }
    await native.invoke("fixture_resync");
    await waitFor("recovered folders", `document.querySelectorAll('${group}').length === 2`);
    assert.deepEqual(await measure("live-edits", performance.now() - edits), { calls: [], wire: [] });
  }

  if (scenario !== "contents") {
    const start = performance.now();
    await click(button("Atlas"));
    if (scenario === "500") {
      await waitFor("retry button", textButton("Retry"));
      const failed = await measure("failed-open", performance.now() - start);
      if (!baseline) assert.deepEqual(failed, {
        calls: [["open_space_branch", "!atlas:localhost"]], wire: Array.from({ length: 3 }, () => ["Atlas", 1, 500]),
      });
      await native.invoke("fixture_fault", { count: 0, status: 200 });
      const retryStart = performance.now();
      await evaluate(`${textButton("Retry")}.click()`);
      await waitFor("retried contents", has(rows));
      const retry = await measure("retry", performance.now() - retryStart);
      if (!baseline) assert.deepEqual(retry, { calls: [["reset_space_branch", "!atlas:localhost"]], wire: [["Atlas", 1, 200]] });
    } else {
      await waitFor("first visible Contents page", has(rows));
      const opened = await measure("open", performance.now() - start);
      if (!baseline) {
        assert.deepEqual(opened, { calls: [["open_space_branch", "!atlas:localhost"]],
          wire: scenario === "429" ? [["Atlas", 1, 429], ["Atlas", 1, 200]] : [["Atlas", 1, 200]] });
        if (scenario === "429") assert(metrics.open.ms >= 1000, "honor Retry-After: 1");
      }
    }
  }
  const discoverable = `[...document.querySelectorAll('${rows}')].some(el => el.innerText.includes('Archive') && el.innerText.includes('Join'))`;
  const pageAlreadyLoaded = Object.values(metrics).some(({ wire }) =>
    wire.some(([parent, page, status]) => parent === "Atlas" && page === 2 && status === 200));
  if (baseline && pageAlreadyLoaded) {
    // The eager baseline can finish the HTTP request before React paints its rows.
    await waitFor("joinable room from eager pagination", discoverable);
  } else {
    if (!baseline) assert.equal(await evaluate(discoverable), false);
    const start = performance.now();
    const more = textButton("Load more");
    await waitFor("page-two action or result", `(${more}) || (${discoverable})`);
    const clicked = await evaluate(`(() => {
      const button = ${more};
      if (!button) return false;
      button.click();
      return true;
    })()`);
    if (!baseline) assert(clicked, "page two requires Load more");
    await waitFor("joinable page-two room", discoverable);
    const paged = await measure("page", performance.now() - start);
    if (!baseline) assert.deepEqual(paged, { calls: [["paginate_space_branch", "!atlas:localhost"]], wire: [["Atlas", 2, 200]] });
  }
  const start = performance.now();
  await click(button("Expand Studio"));
  await waitFor("nested Workshop", `[...document.querySelectorAll('${rows}[aria-level="2"]')].some(el => el.innerText.includes('Workshop'))`);
  const expanded = await measure("contents-subspace", performance.now() - start);
  if (!baseline) assert.deepEqual(expanded, { calls: [["open_space_branch", "!studio:localhost"]], wire: [["Studio", 1, 200]] });
  return { usableMs: Math.round(usableMs), metrics };
}

app.whenReady().then(async () => {
  const native = fixture();
  let code = 0;
  try {
    await native.ready;
    const result = await qualify(native);
    console.log("[space-rail]", JSON.stringify({ scenario, baseline, ...result }));
  } catch (error) {
    code = 1;
    console.error(error);
  } finally {
    if (win) win.destroy();
    try { await native.close(); } catch (error) { console.error(error); code = 1; }
    app.exit(code);
  }
});
