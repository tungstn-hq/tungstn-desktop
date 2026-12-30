// Run against an unpacked/installed resources directory. No capture, room, or GPU required.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const FORBIDDEN_STATIC_IMPORT_RE = /^(nvencodeapi(64)?|nvcuda|nvcuvid)\.dll$/i;
const FFMPEG_IMPORT_RE = /^(avcodec|avutil|avformat|avfilter|avdevice|swscale|swresample)(-\d+)?\.dll$/i;
const EXPECTED_FFMPEG_DLL_RE = /^av(codec|util)-\d+\.dll$/i;
const REQUIRED_FFMPEG_METADATA = [
  "COPYING.GPLv3",
  "LICENSE.md",
  "ffmpeg-config.mak",
  "ffmpeg-config.h",
];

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
 * Pure-Node PE32/PE32+ import directory parser distinguishing regular vs delay-load imports.
 * Allows CI to verify that:
 * - `tungstn-video-worker.exe` has zero static/delay-load NVIDIA/CUDA or FFmpeg imports, and
 * - `tungstn-video-decode-worker.exe` loads FFmpeg DLLs strictly via `/DELAYLOAD` (never
 *   regular imports) with zero NVIDIA/CUDA imports.
 */
function readPeImportDetails(buf) {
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

  const regular = new Set();
  const delayLoad = new Set();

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
        regular.add(name);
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
        delayLoad.add(name);
      }
      off += 32;
    }
  }

  return {
    regular: Array.from(regular),
    delayLoad: Array.from(delayLoad),
  };
}

function readPeImportDlls(buf) {
  const { regular, delayLoad } = readPeImportDetails(buf);
  return Array.from(new Set([...regular, ...delayLoad]));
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

function assertNoFfmpegImports(peBuffer, label = "tungstn-video-worker.exe") {
  const imports = readPeImportDlls(peBuffer);
  const ffmpeg = imports.filter((dll) => FFMPEG_IMPORT_RE.test(dll));
  assert.deepEqual(
    ffmpeg,
    [],
    `${label}: unexpected FFmpeg PE imports detected outside decode worker: ${ffmpeg.join(", ")}`,
  );
  return imports;
}

function assertDecodeWorkerPeImports(
  peBuffer,
  expectedFfmpegDlls = [],
  label = "tungstn-video-decode-worker.exe",
) {
  const { regular, delayLoad } = readPeImportDetails(peBuffer);
  assert.ok(regular.length > 0, `${label}: expected non-empty PE regular import table`);

  const allImports = [...regular, ...delayLoad];
  const forbidden = allImports.filter((dll) => FORBIDDEN_STATIC_IMPORT_RE.test(dll));
  assert.deepEqual(
    forbidden,
    [],
    `${label}: forbidden NVIDIA/CUDA PE imports detected: ${forbidden.join(", ")}`,
  );

  const staticFfmpeg = regular.filter((dll) => FFMPEG_IMPORT_RE.test(dll));
  assert.deepEqual(
    staticFfmpeg,
    [],
    `${label}: FFmpeg DLLs must be delay-loaded, not regular static imports: ${staticFfmpeg.join(", ")}`,
  );

  const unexpectedDelayFfmpeg = delayLoad.filter(
    (dll) => FFMPEG_IMPORT_RE.test(dll) && !EXPECTED_FFMPEG_DLL_RE.test(dll),
  );
  assert.deepEqual(
    unexpectedDelayFfmpeg,
    [],
    `${label}: unexpected FFmpeg delay-load DLL imports: ${unexpectedDelayFfmpeg.join(", ")}`,
  );

  const delayLoadLower = new Set(delayLoad.map((dll) => dll.toLowerCase()));
  const hasDelayAvcodec = delayLoad.some((dll) => /^avcodec-\d+\.dll$/i.test(dll));
  const hasDelayAvutil = delayLoad.some((dll) => /^avutil-\d+\.dll$/i.test(dll));
  assert.ok(
    hasDelayAvcodec && hasDelayAvutil,
    `${label}: expected avcodec-*.dll and avutil-*.dll in PE delay-load imports, found: ${delayLoad.join(", ") || "(none)"}`,
  );

  for (const dll of expectedFfmpegDlls) {
    assert.ok(
      delayLoadLower.has(dll.toLowerCase()),
      `${label}: missing expected delay-load import ${dll} (delay-load: ${delayLoad.join(", ")})`,
    );
  }

  return { regular, delayLoad };
}

function normalizeComparablePath(targetPath) {
  let normalized = String(targetPath);
  if (normalized.startsWith("\\\\?\\") && !normalized.startsWith("\\\\?\\UNC\\")) {
    normalized = normalized.slice(4);
  }
  const isWindowsPath = process.platform === "win32" || /^[a-zA-Z]:[\\/]/.test(normalized);
  if (process.platform === "win32" && fs.existsSync(normalized)) {
    try {
      normalized = fs.realpathSync.native(normalized);
      if (normalized.startsWith("\\\\?\\") && !normalized.startsWith("\\\\?\\UNC\\")) {
        normalized = normalized.slice(4);
      }
    } catch {
      // Fall back to lexical normalization if realpath fails.
    }
  }
  normalized = isWindowsPath
    ? path.win32.normalize(normalized).replace(/[\\/]+$/, "").toLowerCase()
    : path.posix.normalize(normalized.replaceAll("\\", "/")).replace(/\/+$/, "");
  return normalized;
}

function auditWindowsFfmpegDirectory(resourcesDir) {
  const ffmpegDir = path.join(resourcesDir, "native-video-ffmpeg");
  const binDir = path.join(ffmpegDir, "bin");
  assert.ok(
    fs.existsSync(ffmpegDir) && fs.statSync(ffmpegDir).isDirectory(),
    `missing packaged native-video-ffmpeg directory: ${ffmpegDir}`,
  );
  assert.ok(
    fs.existsSync(binDir) && fs.statSync(binDir).isDirectory(),
    `missing packaged native-video-ffmpeg/bin directory: ${binDir}`,
  );

  const entries = fs.readdirSync(binDir, { withFileTypes: true });
  const dlls = [];
  for (const entry of entries) {
    assert.ok(
      entry.isFile(),
      `unexpected non-file entry in native-video-ffmpeg/bin: ${entry.name}`,
    );
    assert.match(
      entry.name,
      EXPECTED_FFMPEG_DLL_RE,
      `unexpected file in native-video-ffmpeg/bin: ${entry.name}`,
    );
    const fullPath = path.join(binDir, entry.name);
    assert.ok(
      fs.statSync(fullPath).size > 0,
      `empty Windows FFmpeg DLL: native-video-ffmpeg/bin/${entry.name}`,
    );
    assertNoForbiddenStaticImports(
      fs.readFileSync(fullPath),
      `native-video-ffmpeg/bin/${entry.name}`,
    );
    dlls.push(entry.name);
  }
  dlls.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

  const hasAvcodec = dlls.some((name) => /^avcodec-\d+\.dll$/i.test(name));
  const hasAvutil = dlls.some((name) => /^avutil-\d+\.dll$/i.test(name));
  assert.ok(
    hasAvcodec && hasAvutil,
    `expected non-empty avcodec-*.dll and avutil-*.dll in ${binDir}, found: ${dlls.join(", ") || "(none)"}`,
  );

  const manifestPath = path.join(ffmpegDir, "build-manifest.json");
  assert.ok(
    fs.existsSync(manifestPath) && fs.statSync(manifestPath).size > 0,
    `missing native-video-ffmpeg/build-manifest.json: ${manifestPath}`,
  );
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.ffmpeg, "8.1.4", `unexpected Windows FFmpeg version in manifest: ${manifest.ffmpeg}`);
  assert.equal(
    manifest.d3d11va_decoder_contract,
    1,
    `unexpected Windows FFmpeg decoder contract: ${manifest.d3d11va_decoder_contract}`,
  );
  assert.ok(Array.isArray(manifest.configure), "missing configure array in FFmpeg manifest");
  for (const requiredFlag of ["--enable-gpl", "--enable-version3", "--disable-nonfree"]) {
    assert.ok(
      manifest.configure.includes(requiredFlag),
      `Windows FFmpeg manifest missing required configure flag: ${requiredFlag}`,
    );
  }
  assert.ok(
    !manifest.configure.includes("--enable-nonfree"),
    "Windows FFmpeg manifest must not enable nonfree components",
  );
  assert.ok(Array.isArray(manifest.dlls), "missing dlls array in FFmpeg manifest");
  const manifestDlls = [...manifest.dlls].sort((a, b) =>
    String(a).toLowerCase().localeCompare(String(b).toLowerCase()),
  );
  assert.deepEqual(
    dlls.map((d) => d.toLowerCase()),
    manifestDlls.map((d) => String(d).toLowerCase()),
    `packaged native-video-ffmpeg/bin DLLs (${dlls.join(", ")}) do not match build-manifest.json (${manifestDlls.join(", ")})`,
  );

  for (const metadata of REQUIRED_FFMPEG_METADATA) {
    const metadataPath = path.join(ffmpegDir, metadata);
    assert.ok(
      fs.existsSync(metadataPath) && fs.statSync(metadataPath).size > 0,
      `missing or empty Windows FFmpeg metadata file: native-video-ffmpeg/${metadata}`,
    );
  }

  return { ffmpegDir, binDir, dlls, manifest };
}

function assertDecodeBuildInfo(buildInfo, options = {}) {
  const { expectedProtocol, expectedBinDir } = options;
  assert.ok(
    buildInfo && typeof buildInfo === "object" && !Array.isArray(buildInfo),
    "decode worker --build-info must return a JSON object",
  );
  assert.equal(buildInfo.backend, "d3d11va", `expected d3d11va backend, got: ${buildInfo.backend}`);
  assert.equal(
    buildInfo.fallback_backend,
    "mf-d3d11",
    `expected mf-d3d11 fallback_backend, got: ${buildInfo.fallback_backend}`,
  );
  if (expectedProtocol !== undefined) {
    assert.equal(
      buildInfo.protocol,
      expectedProtocol,
      `decode worker protocol mismatch: expected ${expectedProtocol}, got ${buildInfo.protocol}`,
    );
  }
  assert.equal(buildInfo.d3d11va_compiled, true, "decode worker must be compiled with D3D11VA FFmpeg");
  assert.equal(
    buildInfo.ffmpeg_dlls_ready,
    true,
    "decode worker must locate and register private FFmpeg DLLs",
  );
  assert.ok(
    typeof buildInfo.ffmpeg_dll_dir === "string" && buildInfo.ffmpeg_dll_dir.length > 0,
    "decode worker --build-info missing ffmpeg_dll_dir",
  );
  if (expectedBinDir !== undefined) {
    assert.equal(
      normalizeComparablePath(buildInfo.ffmpeg_dll_dir),
      normalizeComparablePath(expectedBinDir),
      `decode worker loaded FFmpeg DLLs from unexpected directory: ${buildInfo.ffmpeg_dll_dir} (expected ${expectedBinDir})`,
    );
  }
  assert.ok(
    buildInfo.ffmpeg && typeof buildInfo.ffmpeg === "object" && !Array.isArray(buildInfo.ffmpeg),
    "decode worker --build-info missing ffmpeg metadata object",
  );
  assert.ok(
    typeof buildInfo.ffmpeg.version === "string" && buildInfo.ffmpeg.version.startsWith("8.1.4"),
    `unexpected decode worker ffmpeg.version: ${buildInfo.ffmpeg.version}`,
  );
  assert.ok(
    typeof buildInfo.ffmpeg.license === "string" && buildInfo.ffmpeg.license.includes("GPL version 3"),
    `unexpected decode worker ffmpeg.license: ${buildInfo.ffmpeg.license}`,
  );
  assert.ok(
    typeof buildInfo.ffmpeg.configuration === "string" &&
      buildInfo.ffmpeg.configuration.includes("--disable-nonfree") &&
      !buildInfo.ffmpeg.configuration.includes("--enable-nonfree"),
    "decode worker ffmpeg.configuration must enforce --disable-nonfree",
  );
}

function readExpectedDecodeProtocol() {
  const decodeContract = fs.readFileSync(
    path.join(__dirname, "../../crates/tungstn-media-presentation-protocol/src/windows_decode.rs"),
    "utf8",
  );
  const protocol = Number(/pub const VERSION: u16 = (\d+)/.exec(decodeContract)?.[1]);
  assert.ok(Number.isInteger(protocol) && protocol > 0, "failed to parse windows_decode protocol VERSION");
  return protocol;
}

function auditDecodeWorker(resourcesDir) {
  const decodeExePath = path.join(resourcesDir, "tungstn-video-decode-worker.exe");
  assert.ok(
    fs.existsSync(decodeExePath) && fs.statSync(decodeExePath).size > 0,
    `missing packaged tungstn-video-decode-worker.exe: ${decodeExePath}`,
  );

  const ffmpegAudit = auditWindowsFfmpegDirectory(resourcesDir);
  const decodeImports = assertDecodeWorkerPeImports(
    fs.readFileSync(decodeExePath),
    ffmpegAudit.dlls,
    "tungstn-video-decode-worker.exe",
  );

  const decode = spawnSync(decodeExePath, ["--build-info"], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 15_000,
    cwd: resourcesDir,
  });
  assert.ifError(decode.error);
  assert.equal(decode.status, 0, `packaged decoder startup failed (status ${decode.status}): ${decode.stderr}`);
  const buildInfo = JSON.parse(decode.stdout);
  assertDecodeBuildInfo(buildInfo, {
    expectedProtocol: readExpectedDecodeProtocol(),
    expectedBinDir: ffmpegAudit.binDir,
  });

  console.log(
    `Windows decode worker audit passed (backend=${buildInfo.backend}, ffmpeg=${buildInfo.ffmpeg.version}, delay-load=${ffmpegAudit.dlls.join(", ")}, ${decodeImports.regular.length} regular DLLs, 0 static FFmpeg/NVIDIA imports)`,
  );
  return { ffmpegAudit, decodeImports, buildInfo };
}

function main() {
  const args = process.argv.slice(2);
  const decodeOnly = args.includes("--decode-only");
  const positional = args.filter((arg) => arg !== "--decode-only");
  assert.equal(
    positional.length,
    1,
    "usage: node check-windows-video-package.cjs [--decode-only] <resources-or-target-dir>",
  );
  const resources = path.resolve(positional[0]);
  if (decodeOnly) {
    auditDecodeWorker(resources);
    return;
  }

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
  const workerPe = fs.readFileSync(workerExePath);
  const workerImports = assertNoForbiddenStaticImports(workerPe, "tungstn-video-worker.exe");
  assertNoFfmpegImports(workerPe, "tungstn-video-worker.exe");
  console.log(
    `Packaged Windows video worker PE import audit passed (${workerImports.length} static DLLs, 0 forbidden NVIDIA/CUDA or FFmpeg imports)`,
  );

  const addonCheck = spawnSync(
    process.execPath,
    [path.join(__dirname, "check-windows-presenter.cjs"), path.join(resources, "tungstn-media-presenter.node")],
    { windowsHide: true, stdio: "inherit", timeout: 15_000 },
  );
  assert.equal(addonCheck.status, 0, "packaged addon startup");

  auditDecodeWorker(resources);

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
  FFMPEG_IMPORT_RE,
  EXPECTED_FFMPEG_DLL_RE,
  readPeImportDetails,
  readPeImportDlls,
  assertNoForbiddenStaticImports,
  assertNoFfmpegImports,
  assertDecodeWorkerPeImports,
  auditWindowsFfmpegDirectory,
  assertDecodeBuildInfo,
  auditDecodeWorker,
  normalizeComparablePath,
};
