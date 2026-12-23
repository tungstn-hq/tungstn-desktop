// Run against an unpacked/installed resources directory. No capture, room, or GPU required.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const resources = path.resolve(process.argv[2]);
for (const name of ["tungstn-node.exe", "tungstn-system-helper.exe", "tungstn-video-worker.exe", "tungstn-video-decode-worker.exe", "tungstn-media-presenter.node"]) {
  assert.ok(fs.statSync(path.join(resources, name)).size > 0, `missing packaged ${name}`);
}
const addonCheck = spawnSync(process.execPath, [path.join(__dirname, "check-windows-presenter.cjs"), path.join(resources, "tungstn-media-presenter.node")], { windowsHide: true, stdio: "inherit", timeout: 15_000 });
assert.equal(addonCheck.status, 0, "packaged addon startup");
const decode = spawnSync(path.join(resources, "tungstn-video-decode-worker.exe"), ["--build-info"], { windowsHide: true, encoding: "utf8", timeout: 15_000, cwd: resources });
assert.equal(decode.status, 0, `packaged decoder startup: ${decode.stderr}`);
const decodeContract = fs.readFileSync(path.join(__dirname, "../../crates/tungstn-media-presentation-protocol/src/windows_decode.rs"), "utf8");
assert.deepEqual(JSON.parse(decode.stdout), { backend: "mf-d3d11", protocol: Number(/pub const VERSION: u16 = (\d+)/.exec(decodeContract)?.[1]) });
// Read the current version from the contract so stale cached binaries fail the handshake.
const contract = fs.readFileSync(path.join(__dirname, "../../crates/tungstn-media-worker-protocol/src/codec.rs"), "utf8");
const version = Number(/pub const PROTOCOL_VERSION: u16 = (\d+)/.exec(contract)?.[1]);
assert.ok(version > 0);
const child = spawn(path.join(resources, "tungstn-video-worker.exe"), [], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"], cwd: resources });
let buffer = Buffer.alloc(0);
let stage = 0;
const timer = setTimeout(() => { child.kill(); process.exitCode = 1; }, 15_000);
function send(kind, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(20);
  header.write("TGVW"); header.writeUInt16BE(version, 4); header.writeUInt16BE(kind, 6);
  header.writeBigUInt64BE(17n, 8); header.writeUInt32BE(payload.length, 16);
  child.stdin.write(Buffer.concat([header, payload]));
}
child.on("error", (error) => { clearTimeout(timer); throw error; });
child.stdout.on("data", (data) => {
  buffer = Buffer.concat([buffer, data]);
  assert.ok(buffer.length <= 4096, "bounded startup response");
  while (buffer.length >= 20) {
    assert.equal(buffer.toString("ascii", 0, 4), "TGVW");
    assert.equal(buffer.readUInt16BE(4), version);
    assert.equal(buffer.readBigUInt64BE(8), 17n);
    const length = buffer.readUInt32BE(16);
    assert.ok(length <= 64);
    if (buffer.length < 20 + length) break;
    const kind = buffer.readUInt16BE(6);
    buffer = buffer.subarray(20 + length);
    if (stage === 0) { assert.equal(kind, 0x8001); stage = 1; send(7); }
    else { assert.equal(kind, 0x8006); stage = 2; child.stdin.end(); }
  }
});
child.on("exit", (code) => {
  clearTimeout(timer); assert.equal(code, 0); assert.equal(stage, 2);
  console.log("Packaged Windows video worker: versioned handshake and clean shutdown passed");
});
const hello = Buffer.alloc(4); hello.writeUInt32BE(10_000); send(1, hello);
