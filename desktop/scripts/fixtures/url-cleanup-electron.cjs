const { app, BrowserWindow, clipboard, ipcMain } = require("electron");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const assert = require("node:assert/strict");

app.setPath("userData", join(__dirname, "profile"));
app.commandLine.appendSwitch("ozone-platform", "headless");
app.whenReady().then(async () => {
  // Headless Ozone has its own clipboard. Never overwrite a user's clipboard
  // if this platform cannot provide the expected isolation.
  assert.deepEqual((await clipboard.read()).flatMap((item) => item.types), [], "An isolated clipboard is required");
  ipcMain.handle("qualification-copy", (_event, text) => clipboard.writeText(text));
  const win = new BrowserWindow({ show: true, width: 1000, height: 800, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    preload: join(__dirname, "preload.cjs"),
  } });
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*"] }, (_details, callback) => callback({ cancel: true }));
  const evaluate = (code) => win.webContents.executeJavaScript(code, true);
  const check = (condition, label) => assert.ok(condition, label);
  try {
    await win.loadURL("data:text/html," + encodeURIComponent(`<html><head><style>${readFileSync(join(__dirname, "fixture.css"), "utf8")}</style></head><body></body></html>`));
    const engine = readFileSync(join(__dirname, "cleaner.js"), "utf8");
    const startup = await evaluate(`(() => {
      const start = performance.now(); ${engine}
      const imported = performance.now();
      const result = Cleaner.cleanTrackingUrl("https://example.org/?utm_source=x", {enabled:true, rulesRevision:"qualification"});
      return { importMs: imported-start, initializeAndFirstUrlMs: performance.now()-imported, cleaned: result.url };
    })()`);
    await evaluate(readFileSync(join(__dirname, "fixture.js"), "utf8"));
    await evaluate("qualification.settle()");
    check(await evaluate("qualification.record.previews.length === 0"), "preview must wait for preference");
    await evaluate("qualification.resolvePreference(true)");
    check(await evaluate("qualification.record.previews[0] === qualification.clean"), "preview page URL is cleaned");
    check(await evaluate('document.querySelector("#received a").textContent === qualification.clean'), "literal URL is cleaned");

    await evaluate('qualification.draft("🙂 prefix ")');
    const pasted = await evaluate("qualification.paste(qualification.dirty)");
    check(pasted.value.endsWith("id=42#section"), "native paste cleans");
    check(pasted.selection.start === pasted.value.length, "native paste caret");
    await evaluate('document.execCommand("undo"); qualification.settle()');
    assert.equal((await evaluate("qualification.editorState()")).value, "🙂 prefix ", "paste undo");
    await evaluate('document.execCommand("redo"); qualification.settle()');
    assert.equal((await evaluate("qualification.editorState()")).value, pasted.value, "paste redo");
    await evaluate("qualification.send()");
    check(await evaluate("qualification.record.sends[0].body.endsWith(qualification.clean) && !qualification.record.sends[0].formattedBody.includes('utm_source') && qualification.record.sends[0].replyToEventId === '$reply'"), "reply payload and local echo agree");

    await evaluate("qualification.draft(qualification.dirty)");
    await evaluate("qualification.send()");
    check(await evaluate("qualification.record.sends[1].body === qualification.clean"), "typed/restored draft cleaned at send");
    await evaluate("qualification.edit()");
    await evaluate(`(() => {
      const editor = document.querySelector("[data-inline-message-edit] [contenteditable]");
      editor.focus(); const range = document.createRange(); range.selectNodeContents(editor);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    })()`);
    const edited = await evaluate('qualification.paste("Edited " + qualification.dirty, true)');
    check(!edited.includes("utm_source"), "inline edit paste");
    await evaluate('document.querySelector("[data-testid=inline-message-edit-save]").click(); qualification.settle()');
    check(await evaluate("qualification.record.edits[0].body === 'Edited ' + qualification.clean && !qualification.record.edits[0].formattedBody.includes('utm_source')"), "edit bridge bodies agree");

    await evaluate(`(() => {
      const link = document.querySelector("#received a");
      link.focus();
      const range = document.createRange(); range.selectNodeContents(link);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    })()`);
    win.webContents.copy();
    await evaluate("qualification.settle()");
    assert.equal(await clipboard.readText(), await evaluate("qualification.clean"), "native selection copies visible URL");
    const htmlItem = (await clipboard.read()).find((item) => item.types.includes("text/html"));
    const copiedHtml = htmlItem ? await (await htmlItem.getType("text/html")).text() : "";
    check(copiedHtml.includes("id=42#section") && !copiedHtml.includes("utm_source"), "native selection HTML contains cleaned href");
    await evaluate('document.querySelector("#received a").dispatchEvent(new MouseEvent("contextmenu", {bubbles:true,cancelable:true,clientX:10,clientY:10})); qualification.settle()');
    check(await evaluate('Boolean(document.querySelector("[role=menuitem]"))'), "native link context menu opens");
    clipboard.clear();
    await evaluate('document.querySelector("[role=menuitem]").click(); qualification.settle()');
    assert.equal(await clipboard.readText(), await evaluate("qualification.clean"), "Copy link writes cleaned URL");
    await evaluate('document.querySelector("#received a").focus()');
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    await evaluate("qualification.settle()");
    check(await evaluate("qualification.record.opens.at(-1) === qualification.clean"), "keyboard opening uses cleaned URL");
    await evaluate('document.querySelector("#received a").dispatchEvent(new MouseEvent("auxclick", {bubbles:true,button:1})); qualification.settle()');
    check(await evaluate("qualification.record.opens.at(-1) === qualification.clean"), "middle opening uses cleaned URL");
    await evaluate("qualification.copyJson()");
    assert.equal(JSON.parse(await clipboard.readText()).content.body, await evaluate("qualification.dirty"), "raw event JSON stays original");

    await evaluate("qualification.toggle(false)");
    check(await evaluate("qualification.record.previews.at(-1) === qualification.dirty && document.querySelector('#received a').textContent === qualification.dirty"), "disabled policy restores links and preview");
    await evaluate("qualification.draft('')");
    assert.equal((await evaluate("qualification.paste(qualification.dirty)")).value, await evaluate("qualification.dirty"), "disabled paste");
    await evaluate("qualification.send()");
    check(await evaluate("qualification.record.sends.at(-1).body === qualification.dirty"), "disabled send");
    const performance = await evaluate("qualification.profile()");
    console.log(JSON.stringify({ checks: "passed", startup, performance }));
  } finally {
    clipboard.clear();
    win.destroy();
    app.quit();
  }
}).catch((error) => { console.error(error); app.exit(1); });
