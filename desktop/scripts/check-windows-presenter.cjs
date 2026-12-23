// Load the actual staged N-API binary, exercise pipe creation and bounded shutdown.
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const path = require("node:path");
const addon = require(path.resolve(process.argv[2]));
assert.equal(addon.isWindowsPresentationSupported(), true);
for (let iteration = 0; iteration < 20; iteration++) {
  const nonce = randomBytes(16).toString("hex");
  const receiver = new addon.WindowsPresentationReceiver(nonce);
  assert.ok(!receiver.pipePath.includes(nonce));
  assert.match(receiver.pipePath, /^\\\\\.\\pipe\\tungstn-present-/);
  receiver.start(() => assert.fail("no producer is connected"));
  receiver.release("stale:1");
  receiver.close();
  receiver.close();
}
console.log("Windows presenter: staged addon loads; 20 open/close cycles passed");

async function checkUnexpectedPeer() {
  const receiver = new addon.WindowsPresentationReceiver(randomBytes(16).toString("hex"));
  receiver.setExpectedPid(process.ppid);
  receiver.start(() => assert.fail("unexpected peer delivered a frame"));
  const socket = require("node:net").createConnection(receiver.pipePath);
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("unbound peer remained connected")), 3000);
      socket.on("error", error => { if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error); });
      socket.once("close", () => { clearTimeout(timeout); resolve(); });
    });
  } finally { socket.destroy(); receiver.close(); }
}
checkUnexpectedPeer().catch(error => { console.error(error); process.exitCode = 1; });

if (process.argv[3]) {
  const { spawn } = require("node:child_process");
  const nonce = randomBytes(16).toString("hex");
  const receiver = new addon.WindowsPresentationReceiver(nonce);
  const frames = new Set();
  receiver.start((frame) => {
    assert.equal(frame.platform, "windows");
    assert.equal(frame.formatNamespace, "cpu");
    assert.equal(frame.pixelFormat, "i420");
    assert.equal(frame.zeroCpuReadback, false);
    assert.equal(frame.preparationPath, "cpu-frame");
    assert.deepEqual([...frame.pixels], [16, 32, 64, 128, 128, 128]);
    assert.equal(frame.trackId, "windows-fixture");
    assert.equal(frame.presentationEpoch, "42");
    assert.equal(frames.has(frame.frameToken), false);
    frames.add(frame.frameToken);
    receiver.release("41:1");
    receiver.release(frame.frameToken);
    receiver.release(frame.frameToken);
  });
  const child = spawn(path.resolve(process.argv[3]), [], {
    windowsHide: true,
    env: { ...process.env, TUNGSTN_PRESENTATION_PIPE: receiver.pipePath,
      TUNGSTN_PRESENTATION_NONCE: nonce, TUNGSTN_PRESENTATION_PID: String(process.pid) },
    stdio: "inherit",
  });
  receiver.setExpectedPid(child.pid);
  const timeout = setTimeout(() => { child.kill(); receiver.close(); process.exitCode = 1; }, 10_000);
  child.on("error", (error) => { clearTimeout(timeout); receiver.close(); throw error; });
  child.on("exit", (code) => {
    clearTimeout(timeout);
    receiver.close();
    assert.equal(code, 0);
    assert.equal(frames.size, 3);
    console.log("Windows presenter: cross-process pixels and exactly-once releases passed");
  });
}
