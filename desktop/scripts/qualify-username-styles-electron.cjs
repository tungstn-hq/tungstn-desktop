const { app, BrowserWindow, contentTracing } = require("electron");
const { join } = require("node:path");
const { writeFileSync } = require("node:fs");
const directory = process.env.TUNGSTN_USERNAME_QUALIFICATION;
app.setPath("userData", join(directory, "user-data"));
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, focusable: false, width: 1100, height: 1120, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  // Keep physical pointer input out of the stationary trace and let it reach
  // the user's app underneath. Controls are exercised through the DOM below.
  window.setIgnoreMouseEvents(true);
  window.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(file:|data:|devtools:)/.test(details.url) }));
  const evaluate = (source) => window.webContents.executeJavaScript(source);
  await window.loadFile(join(directory, "renderer/scripts/username-style-fixture.html"));
  // Hold page focus during traces so using another app cannot perturb the sample.
  // Visibility and reduced-motion checks below still use real renderer events.
  window.webContents.debugger.attach("1.3");
  await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  window.showInactive();
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await evaluate("Boolean(window.usernameStyleFixture?.ready)")) break;
    await delay(50);
  }
  await evaluate("document.fonts.ready");
  await delay(300);
  writeFileSync(join(directory, "font-picker.png"), (await window.webContents.capturePage()).toPNG());
  const fonts = await evaluate("[...document.fonts].filter(face => face.family.includes('tungstn-username-')).map(face => ({family: face.family, status: face.status}))");
  if (fonts.length !== 8 || fonts.some((face) => face.status !== "loaded")) throw new Error(`Not all eight bundled fonts loaded offline: ${JSON.stringify(fonts)}`);
  const settle = () => evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await evaluate("[...document.querySelectorAll('button')].find(button => button.textContent === 'Gradient').click()");
  await settle();
  const sliderLabel = await evaluate("(() => { const slider = document.querySelector('[role=slider]'); return document.getElementById(slider.getAttribute('aria-labelledby'))?.textContent; })()");
  if (!sliderLabel?.startsWith("Angle:")) throw new Error("Angle slider has no accessible label");
  await evaluate("document.querySelector('[role=switch]').click()");
  await settle();
  const choose = async (label, option) => {
    await evaluate(`(() => { const label = [...document.querySelectorAll('label')].find(el => el.textContent === ${JSON.stringify(label)}); document.getElementById(label.htmlFor).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); })()`);
    await settle();
    await evaluate(`[...document.querySelectorAll('[role=option]')].find(el => el.textContent === ${JSON.stringify(option)}).click()`);
    await settle();
  };
  await choose("Animation style", "Radial loop · outward");
  await choose("Easing", "Ease out · slow down");
  await choose("Animation speed", "Fast (4 s)");
  await evaluate("document.querySelector('[role=switch]').closest('.space-y-3').parentElement.scrollIntoView({ block: 'center' })");
  await delay(250);
  const editorControls = await evaluate("({ selections: [...document.querySelectorAll('[role=combobox]')].map(el => el.textContent), previewAnimations: document.getAnimations().length, nativeRangeOrSelect: document.querySelectorAll('input[type=range],select').length, radialPreviews: [...document.querySelectorAll('span[style]')].filter(el => getComputedStyle(el).backgroundImage.startsWith('repeating-radial-gradient')).length })");
  if (editorControls.previewAnimations !== 5 || editorControls.nativeRangeOrSelect !== 0 || editorControls.radialPreviews !== 6) throw new Error(`Invalid editor preview: ${JSON.stringify(editorControls)}`);
  writeFileSync(join(directory, "animation-picker.png"), (await window.webContents.capturePage()).toPNG());
  await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  await delay(100);
  if (await evaluate("document.getAnimations().length") !== 0) throw new Error("Editor preview ignores reduced motion");
  await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] });
  await evaluate("window.scrollTo(0, 0)");
  const reports = [];
  const loops = ["loop_right", "loop_left", "radial_out", "radial_in"];
  const loopBoundaries = [];
  for (const mode of ["default", "static", "animated", ...loops]) {
    await evaluate(`window.usernameStyleFixture.setMode(${JSON.stringify(mode)})`);
    await contentTracing.startRecording({ included_categories: ["devtools.timeline", "blink", "cc"] });
    await delay(400);
    const before = await evaluate("({ commits: window.usernameStyleFixture.commits, rows: [...document.querySelector('#timeline').children].map(row => row.getBoundingClientRect().height), animations: document.getAnimations().length, sibling: getComputedStyle(document.querySelector('#sentinel')).color })");
    const frames = await evaluate("new Promise(resolve => { const gaps=[]; let previous=performance.now(); const start=previous; function tick(now) { gaps.push(now-previous); previous=now; if(now-start<2000) requestAnimationFrame(tick); else resolve(gaps); } requestAnimationFrame(tick); })");
    const after = await evaluate("({ commits: window.usernameStyleFixture.commits, rows: [...document.querySelector('#timeline').children].map(row => row.getBoundingClientRect().height), animations: document.getAnimations().length, sibling: getComputedStyle(document.querySelector('#sentinel')).color, gradient: getComputedStyle(document.querySelector('#timeline span')).backgroundImage })");
    await contentTracing.stopRecording(join(directory, `${mode}-trace.json`));
    if (JSON.stringify(before.rows) !== JSON.stringify(after.rows) || before.commits !== after.commits || after.animations > 24 || after.sibling !== "rgb(255, 0, 0)") {
      const activity = await evaluate("({ commitTimes: window.usernameStyleFixture.commitTimes, environmentEvents: window.usernameStyleFixture.environmentEvents })");
      throw new Error(`Unstable ${mode} rendering: ${JSON.stringify({ before, after, activity })}`);
    }
    if (mode !== "default" && mode !== "static" && after.animations === 0) throw new Error("Animation qualification did not exercise motion");
    reports.push({ mode, ...after, commitsDuringCapture: after.commits - before.commits, frameCount: frames.length, maxFrameMs: Math.max(...frames), meanFrameMs: frames.reduce((sum, value) => sum + value, 0) / frames.length });
    if (loops.includes(mode)) {
      const rect = await evaluate("(() => { const r = document.querySelector('#timeline span').getBoundingClientRect(); return { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.width), height: Math.ceil(r.height) }; })()");
      const frame = async (time) => {
        await evaluate(`document.getAnimations().forEach(animation => { animation.pause(); animation.effect.updateTiming({ iterations: 1, fill: 'both' }); animation.currentTime = ${time}; })`);
        await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        return (await window.webContents.capturePage(rect)).toBitmap();
      };
      const first = await frame(0);
      const middle = await frame(1500);
      const phase = await evaluate("getComputedStyle(document.querySelector('#timeline span')).getPropertyValue('--tungstn-username-phase')");
      const last = await frame(6000);
      const seamless = first.equals(last);
      const moves = !first.equals(middle);
      const expectedPhase = mode === "loop_right" || mode === "radial_out" ? "25%" : "-25%";
      if (!seamless || !moves || phase !== expectedPhase) throw new Error(`Invalid loop ${mode}: ${JSON.stringify({ seamless, moves, phase })}`);
      loopBoundaries.push({ mode, seamless, moves, phaseAtQuarterCycle: phase });
      await evaluate("document.getAnimations().forEach(animation => { animation.effect.updateTiming({ iterations: Infinity }); animation.currentTime = 0; animation.play(); })");
    }
  }
  const media = async (features) => {
    await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features });
    await delay(200);
    return evaluate("({ animations: document.getAnimations().length, paint: getComputedStyle(document.querySelector('#timeline span')).backgroundImage, fill: getComputedStyle(document.querySelector('#timeline span')).webkitTextFillColor })");
  };
  const reducedMotion = await media([{ name: "prefers-reduced-motion", value: "reduce" }]);
  if (reducedMotion.animations !== 0) throw new Error("Reduced motion did not stop animation");
  const forcedColors = await media([{ name: "forced-colors", value: "active" }]);
  if (forcedColors.animations !== 0 || forcedColors.paint !== "none" || forcedColors.fill === "rgba(0, 0, 0, 0)") throw new Error("Forced colors did not restore readable text");
  await media([]);
  await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false });
  window.hide(); await delay(200);
  const hiddenAnimations = await evaluate("document.getAnimations().length");
  if (hiddenAnimations !== 0) throw new Error("Animation work continued while hidden");
  writeFileSync(join(directory, "report.json"), JSON.stringify({ electron: process.versions.electron, platform: process.platform, focusEmulatedDuringTraces: true, fonts, editorControls, reports, loopBoundaries, reducedMotion, forcedColors, hiddenAnimations }, null, 2));
  console.log("[username-qualification] passed");
  app.quit();
}).catch((error) => { console.error(error); app.exit(1); });
