// Run against an unpacked/installed resources directory. No capture, room, or GPU required.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const FORBIDDEN_STATIC_IMPORT_RE = /^(nvencodeapi(64)?|nvcuda|nvcuvid)\.dll$/i;

function readCString(buf, offset) {
  if (offset === null || offset < 0 || offset >= buf.length) return null;
  let end = offset;
  while (end < buf.length && buf[end] !== 0) {
    end += 1;
    if (end - offset > 512) return null;
  }
  if (end === offset || end >= buf.length) return null;
  return buf.toString("ascii", offset, end);
}

/**
 * Pure-Node PE32/PE32+ import directory parser (regular + delay-load imports).
 * Returns imported DLL names so CI verifies `tungstn-video-worker.exe` has zero static
 * imports of `nvEncodeAPI64.dll` or `nvcuda.dll` without external binutils/dumpbin tools.
 */
function readPeImportDlls(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length >= 0x40, "PE buffer too small for DOS header");
  assert.equal(buf.toString("ascii", 0, 2), "MZ", "missing MZ DOS signature");
  const peOffset = buf.readUInt32LE(0x3c);
  assert.ok(peOffset + 24 <= buf.length, "PE header offset out of bounds");
  assert.equal(buf.toString("ascii", peOffset, peOffset + 4), "PE\0\0", "missing PE signature");

  const coffOffset = peOffset + 4;
  const numberOfSections = buf.readUInt16LE(coffOffset + 2);
  const sizeOfOptionalHeader = buf.readUInt16LE(coffOffset + 16);
  const optOffset = coffOffset + 20;
  assert.ok(optOffset + sizeOfOptionalHeader <= buf.length, "PE optional header out of bounds");
  assert.ok(sizeOfOptionalHeader >= 96, "PE optional header too small");

  const magic = buf.readUInt16LE(optOffset);
  let rvaCountOffset;
  let dataDirOffset;
  let imageBase = 0n;
  if (magic === 0x10b) {
    // PE32
    rvaCountOffset = optOffset + 92;
    dataDirOffset = optOffset + 96;
    imageBase = BigInt(buf.readUInt32LE(optOffset + 28));
  } else if (magic === 0x20b) {
    // PE32+
    assert.ok(sizeOfOptionalHeader >= 112, "PE32+ optional header too small");
    rvaCountOffset = optOffset + 108;
    dataDirOffset = optOffset + 112;
    imageBase = buf.readBigUInt64LE(optOffset + 24);
  } else {
    assert.fail(`unsupported PE optional header magic: 0x${magic.toString(16)}`);
  }

  const numberOfRvaAndSizes = buf.readUInt32LE(rvaCountOffset);
  const sectionTableOffset = optOffset + sizeOfOptionalHeader;
  assert.ok(
    sectionTableOffset + numberOfSections * 40 <= buf.length,
    "PE section table out of bounds",
  );

  const sections = [];
  let minSectionRaw = buf.length;
  for (let i = 0; i < numberOfSections; i += 1) {
    const s = sectionTableOffset + i * 40;
    const virtualSize = buf.readUInt32LE(s + 8);
    const virtualAddress = buf.readUInt32LE(s + 12);
    const sizeOfRawData = buf.readUInt32LE(s + 16);
    const pointerToRawData = buf.readUInt32LE(s + 20);
    if (pointerToRawData > 0 && pointerToRawData < minSectionRaw) {
      minSectionRaw = pointerToRawData;
    }
    sections.push({ virtualSize, virtualAddress, sizeOfRawData, pointerToRawData });
  }

  function rvaToOffset(rva) {
    if (rva === 0) return null;
    for (const sec of sections) {
      const span = Math.max(sec.virtualSize, sec.sizeOfRawData);
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
        const delta = rva - sec.virtualAddress;
        if (delta < sec.sizeOfRawData && sec.pointerToRawData + delta < buf.length) {
          return sec.pointerToRawData + delta;
        }
        return null;
      }
    }
    if (rva < minSectionRaw && rva < buf.length) {
      return rva;
    }
    return null;
  }

  function readDataDirectory(index) {
    if (index >= numberOfRvaAndSizes) return { rva: 0, size: 0 };
    const off = dataDirOffset + index * 8;
    if (off + 8 > optOffset + sizeOfOptionalHeader) return { rva: 0, size: 0 };
    return { rva: buf.readUInt32LE(off), size: buf.readUInt32LE(off + 4) };
  }

  const dlls = new Set();

  // Data Directory 1: Regular Import Directory Table (20-byte IMAGE_IMPORT_DESCRIPTOR entries).
  const importDir = readDataDirectory(1);
  if (importDir.rva !== 0) {
    let off = rvaToOffset(importDir.rva);
    assert.notEqual(off, null, "unable to map PE import directory RVA to file offset");
    while (off + 20 <= buf.length) {
      const origFirstThunk = buf.readUInt32LE(off);
      const timeDateStamp = buf.readUInt32LE(off + 4);
      const forwarderChain = buf.readUInt32LE(off + 8);
      const nameRva = buf.readUInt32LE(off + 12);
      const firstThunk = buf.readUInt32LE(off + 16);
      if (
        origFirstThunk === 0 &&
        timeDateStamp === 0 &&
        forwarderChain === 0 &&
        nameRva === 0 &&
        firstThunk === 0
      ) {
        break;
      }
      if (nameRva !== 0) {
        const name = readCString(buf, rvaToOffset(nameRva));
        assert.ok(name, `failed to read PE import DLL name at RVA 0x${nameRva.toString(16)}`);
        dlls.add(name);
      }
      off += 20;
    }
  }

  // Data Directory 13: Delay Import Descriptor Table (32-byte ImgDelayDescr entries).
  const delayDir = readDataDirectory(13);
  if (delayDir.rva !== 0) {
    let off = rvaToOffset(delayDir.rva);
    assert.notEqual(off, null, "unable to map PE delay-import directory RVA to file offset");
    while (off + 32 <= buf.length) {
      const attrs = buf.readUInt32LE(off);
      const rawName = buf.readUInt32LE(off + 4);
      const hmod = buf.readUInt32LE(off + 8);
      const iat = buf.readUInt32LE(off + 12);
      if (attrs === 0 && rawName === 0 && hmod === 0 && iat === 0) {
        break;
      }
      if (rawName !== 0) {
        const nameRva = (attrs & 1) !== 0 ? rawName : Number(BigInt(rawName) - imageBase);
        const name = readCString(buf, rvaToOffset(nameRva));
        assert.ok(name, `failed to read PE delay-import DLL name at RVA 0x${nameRva.toString(16)}`);
        dlls.add(name);
      }
      off += 32;
    }
  }

  return Array.from(dlls);
}

function assertNoForbiddenStaticImports(peBuffer, label = "tungstn-video-worker.exe") {
  const imports = readPeImportDlls(peBuffer);
  assert.ok(imports.length > 0, `${label}: expected non-empty PE static import table`);
  const forbidden = imports.filter((dll) => FORBIDDEN_STATIC_IMPORT_RE.test(dll));
  assert.deepEqual(
    forbidden,
    [],
    `${label}: forbidden static NVIDIA/CUDA PE imports detected: ${forbidden.join(", ")}`,
  );
  return imports;
}

function main() {
  const resources = path.resolve(process.argv[2]);
  for (const name of [
    "tungstn-node.exe",
    "tungstn-system-helper.exe",
    "tungstn-video-worker.exe",
    "tungstn-video-decode-worker.exe",
    "tungstn-media-presenter.node",
  ]) {
    assert.ok(fs.statSync(path.join(resources, name)).size > 0, `missing packaged ${name}`);
  }

  const workerExePath = path.join(resources, "tungstn-video-worker.exe");
  const workerImports = assertNoForbiddenStaticImports(
    fs.readFileSync(workerExePath),
    "tungstn-video-worker.exe",
  );
  console.log(
    `Packaged Windows video worker PE import audit passed (${workerImports.length} static DLLs, 0 forbidden NVIDIA/CUDA imports)`,
  );

  const addonCheck = spawnSync(
    process.execPath,
    [path.join(__dirname, "check-windows-presenter.cjs"), path.join(resources, "tungstn-media-presenter.node")],
    { windowsHide: true, stdio: "inherit", timeout: 15_000 },
  );
  assert.equal(addonCheck.status, 0, "packaged addon startup");

  const decode = spawnSync(path.join(resources, "tungstn-video-decode-worker.exe"), ["--build-info"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 15_000,
    cwd: resources,
  });
  assert.equal(decode.status, 0, `packaged decoder startup: ${decode.stderr}`);
  const decodeContract = fs.readFileSync(
    path.join(__dirname, "../../crates/tungstn-media-presentation-protocol/src/windows_decode.rs"),
    "utf8",
  );
  assert.deepEqual(JSON.parse(decode.stdout), {
    backend: "mf-d3d11",
    protocol: Number(/pub const VERSION: u16 = (\d+)/.exec(decodeContract)?.[1]),
  });

  // Read the current version from the contract so stale cached binaries fail the handshake.
  const contract = fs.readFileSync(
    path.join(__dirname, "../../crates/tungstn-media-worker-protocol/src/codec.rs"),
    "utf8",
  );
  const version = Number(/pub const PROTOCOL_VERSION: u16 = (\d+)/.exec(contract)?.[1]);
  assert.ok(version > 0);
  const child = spawn(workerExePath, [], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
    cwd: resources,
  });
  let buffer = Buffer.alloc(0);
  let stage = 0;
  const timer = setTimeout(() => {
    child.kill();
    process.exitCode = 1;
  }, 15_000);
  function send(kind, payload = Buffer.alloc(0)) {
    const header = Buffer.alloc(20);
    header.write("TGVW");
    header.writeUInt16BE(version, 4);
    header.writeUInt16BE(kind, 6);
    header.writeBigUInt64BE(17n, 8);
    header.writeUInt32BE(payload.length, 16);
    child.stdin.write(Buffer.concat([header, payload]));
  }
  child.on("error", (error) => {
    clearTimeout(timer);
    throw error;
  });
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
      if (stage === 0) {
        assert.equal(kind, 0x8001);
        stage = 1;
        send(7);
      } else {
        assert.equal(kind, 0x8006);
        stage = 2;
        child.stdin.end();
      }
    }
  });
  child.on("exit", (code) => {
    clearTimeout(timer);
    assert.equal(code, 0);
    assert.equal(stage, 2);
    console.log("Packaged Windows video worker: versioned handshake and clean shutdown passed");
  });
  const hello = Buffer.alloc(4);
  hello.writeUInt32BE(10_000);
  send(1, hello);
}

if (require.main === module) {
  main();
}

module.exports = {
  FORBIDDEN_STATIC_IMPORT_RE,
  readPeImportDlls,
  assertNoForbiddenStaticImports,
};
