import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const {
  readPeImportDetails,
  readPeImportDlls,
  assertNoForbiddenStaticImports,
  assertNoFfmpegImports,
  assertDecodeWorkerPeImports,
  auditWindowsFfmpegDirectory,
  assertDecodeBuildInfo,
} = require("./check-windows-video-package.cjs");

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Builds a minimal valid PE32+ image with one `.rdata` section containing
 * regular (Data Directory 1) and/or delay-load (Data Directory 13) import tables.
 */
function buildSyntheticPe64({
  regular = [],
  delayLoad = [],
  delayUseRva = true,
  imageBase = 0x140000000n,
} = {}) {
  const peOffset = 0x80;
  const optHeaderSize = 0xf0; // PE32+ with 16 data directories
  const sectionRawOffset = 0x200;
  const sectionVirtualAddress = 0x1000;

  const stringOffsets = [];
  let cursor = 0;

  const regularTableOffset = regular.length > 0 ? cursor : null;
  if (regularTableOffset !== null) {
    cursor += (regular.length + 1) * 20;
  }

  const delayTableOffset = delayLoad.length > 0 ? cursor : null;
  if (delayTableOffset !== null) {
    cursor += (delayLoad.length + 1) * 32;
  }

  const regularNameRvas = [];
  for (const dll of regular) {
    const start = cursor;
    regularNameRvas.push(sectionVirtualAddress + start);
    stringOffsets.push({ offset: start, text: dll });
    cursor += Buffer.byteLength(dll, "ascii") + 1;
  }

  const delayNameRvas = [];
  for (const dll of delayLoad) {
    const start = cursor;
    delayNameRvas.push(sectionVirtualAddress + start);
    stringOffsets.push({ offset: start, text: dll });
    cursor += Buffer.byteLength(dll, "ascii") + 1;
  }

  const sectionSize = Math.max(0x200, Math.ceil(cursor / 0x200) * 0x200);
  const buf = Buffer.alloc(sectionRawOffset + sectionSize);

  // DOS header
  buf.write("MZ", 0, "ascii");
  buf.writeUInt32LE(peOffset, 0x3c);

  // PE signature + COFF header
  buf.write("PE\0\0", peOffset, "ascii");
  const coff = peOffset + 4;
  buf.writeUInt16LE(0x8664, coff); // Machine: AMD64
  buf.writeUInt16LE(1, coff + 2); // NumberOfSections
  buf.writeUInt16LE(optHeaderSize, coff + 16); // SizeOfOptionalHeader

  // PE32+ optional header
  const opt = coff + 20;
  buf.writeUInt16LE(0x20b, opt); // Magic: PE32+
  buf.writeBigUInt64LE(imageBase, opt + 24);
  buf.writeUInt32LE(16, opt + 108); // NumberOfRvaAndSizes

  const dataDir = opt + 112;
  if (regularTableOffset !== null) {
    buf.writeUInt32LE(sectionVirtualAddress + regularTableOffset, dataDir + 1 * 8);
    buf.writeUInt32LE((regular.length + 1) * 20, dataDir + 1 * 8 + 4);
  }
  if (delayTableOffset !== null) {
    buf.writeUInt32LE(sectionVirtualAddress + delayTableOffset, dataDir + 13 * 8);
    buf.writeUInt32LE((delayLoad.length + 1) * 32, dataDir + 13 * 8 + 4);
  }

  // Single section header (.rdata)
  const sec = opt + optHeaderSize;
  buf.write(".rdata\0\0", sec, "ascii");
  buf.writeUInt32LE(sectionSize, sec + 8); // VirtualSize
  buf.writeUInt32LE(sectionVirtualAddress, sec + 12); // VirtualAddress
  buf.writeUInt32LE(sectionSize, sec + 16); // SizeOfRawData
  buf.writeUInt32LE(sectionRawOffset, sec + 20); // PointerToRawData

  if (regularTableOffset !== null) {
    for (let i = 0; i < regular.length; i += 1) {
      const off = sectionRawOffset + regularTableOffset + i * 20;
      buf.writeUInt32LE(regularNameRvas[i], off + 12); // Name RVA
      buf.writeUInt32LE(0x2000 + i * 8, off + 16); // FirstThunk
    }
  }

  if (delayTableOffset !== null) {
    for (let i = 0; i < delayLoad.length; i += 1) {
      const off = sectionRawOffset + delayTableOffset + i * 32;
      const attrs = delayUseRva ? 1 : 0;
      const rawName = delayUseRva
        ? delayNameRvas[i]
        : Number(imageBase + BigInt(delayNameRvas[i]));
      buf.writeUInt32LE(attrs, off);
      buf.writeUInt32LE(rawName >>> 0, off + 4);
      buf.writeUInt32LE(0x3000 + i * 8, off + 8);
      buf.writeUInt32LE(0x4000 + i * 8, off + 12);
    }
  }

  for (const { offset, text } of stringOffsets) {
    buf.write(text, sectionRawOffset + offset, "ascii");
    buf[sectionRawOffset + offset + Buffer.byteLength(text, "ascii")] = 0;
  }

  return buf;
}

function createValidStagedResources({
  avcodecName = "avcodec-62.dll",
  avutilName = "avutil-60.dll",
  manifestOverrides = {},
  avcodecImports = ["avutil-60.dll", "KERNEL32.dll"],
  avutilImports = ["bcrypt.dll", "KERNEL32.dll"],
} = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tungstn-win-video-pkg-"));
  tempDirs.push(dir);

  const ffmpegDir = path.join(dir, "native-video-ffmpeg");
  const binDir = path.join(ffmpegDir, "bin");
  mkdirSync(binDir, { recursive: true });

  writeFileSync(path.join(binDir, avcodecName), buildSyntheticPe64({ regular: avcodecImports }));
  writeFileSync(path.join(binDir, avutilName), buildSyntheticPe64({ regular: avutilImports }));

  const manifest = {
    ffmpeg: "8.1.4",
    d3d11va_decoder_contract: 1,
    dlls: [avcodecName, avutilName],
    configure: [
      "--toolchain=msvc",
      "--enable-shared",
      "--disable-static",
      "--enable-gpl",
      "--enable-version3",
      "--disable-nonfree",
      "--enable-d3d11va",
    ],
    ...manifestOverrides,
  };
  writeFileSync(path.join(ffmpegDir, "build-manifest.json"), JSON.stringify(manifest, null, 2));
  for (const metadata of ["COPYING.GPLv3", "LICENSE.md", "ffmpeg-config.mak", "ffmpeg-config.h"]) {
    writeFileSync(path.join(ffmpegDir, metadata), `stub ${metadata}\n`);
  }

  return { dir, ffmpegDir, binDir };
}

describe("check-windows-video-package", () => {
  it("distinguishes regular PE imports from delay-load PE imports", () => {
    const pe = buildSyntheticPe64({
      regular: ["KERNEL32.dll", "d3d11.dll", "dxgi.dll"],
      delayLoad: ["avcodec-62.dll", "avutil-60.dll"],
    });

    expect(readPeImportDetails(pe)).toEqual({
      regular: ["KERNEL32.dll", "d3d11.dll", "dxgi.dll"],
      delayLoad: ["avcodec-62.dll", "avutil-60.dll"],
    });
    expect(readPeImportDlls(pe)).toEqual([
      "KERNEL32.dll",
      "d3d11.dll",
      "dxgi.dll",
      "avcodec-62.dll",
      "avutil-60.dll",
    ]);
  });

  it("supports legacy VA-based delay-load descriptors", () => {
    const pe = buildSyntheticPe64({
      regular: ["KERNEL32.dll"],
      delayLoad: ["avcodec-62.dll", "avutil-60.dll"],
      delayUseRva: false,
      imageBase: 0x00400000n,
    });

    expect(readPeImportDetails(pe)).toEqual({
      regular: ["KERNEL32.dll"],
      delayLoad: ["avcodec-62.dll", "avutil-60.dll"],
    });
  });

  it("accepts a decode worker that only delay-loads FFmpeg and has zero NVIDIA/CUDA imports", () => {
    const pe = buildSyntheticPe64({
      regular: ["KERNEL32.dll", "d3d11.dll", "dxgi.dll", "mfplat.dll"],
      delayLoad: ["avcodec-62.dll", "avutil-60.dll"],
    });

    expect(assertDecodeWorkerPeImports(pe, ["avcodec-62.dll", "avutil-60.dll"])).toEqual({
      regular: ["KERNEL32.dll", "d3d11.dll", "dxgi.dll", "mfplat.dll"],
      delayLoad: ["avcodec-62.dll", "avutil-60.dll"],
    });
  });

  it("rejects regular static imports of avcodec/avutil in the decode worker", () => {
    const pe = buildSyntheticPe64({
      regular: ["KERNEL32.dll", "avcodec-62.dll", "d3d11.dll"],
      delayLoad: ["avutil-60.dll"],
    });

    expect(() => assertDecodeWorkerPeImports(pe, ["avcodec-62.dll", "avutil-60.dll"])).toThrow(
      /must be delay-loaded, not regular static imports: avcodec-62\.dll/,
    );
  });

  it("rejects decode workers missing required FFmpeg delay-load imports", () => {
    const pe = buildSyntheticPe64({
      regular: ["KERNEL32.dll", "d3d11.dll"],
      delayLoad: ["avcodec-62.dll"],
    });

    expect(() => assertDecodeWorkerPeImports(pe, ["avcodec-62.dll", "avutil-60.dll"])).toThrow(
      /expected avcodec-\*\.dll and avutil-\*\.dll in PE delay-load imports/,
    );
  });

  it("rejects forbidden NVIDIA/CUDA imports in regular or delay-load tables", () => {
    for (const forbiddenDll of ["nvEncodeAPI64.dll", "nvencodeapi.dll", "nvcuda.dll", "nvcuvid.dll"]) {
      const regularForbidden = buildSyntheticPe64({
        regular: ["KERNEL32.dll", forbiddenDll],
        delayLoad: ["avcodec-62.dll", "avutil-60.dll"],
      });
      expect(() => assertNoForbiddenStaticImports(regularForbidden)).toThrow(/forbidden static NVIDIA\/CUDA/);
      expect(() => assertDecodeWorkerPeImports(regularForbidden)).toThrow(/forbidden NVIDIA\/CUDA/);

      const delayForbidden = buildSyntheticPe64({
        regular: ["KERNEL32.dll"],
        delayLoad: ["avcodec-62.dll", "avutil-60.dll", forbiddenDll],
      });
      expect(() => assertNoForbiddenStaticImports(delayForbidden)).toThrow(/forbidden static NVIDIA\/CUDA/);
      expect(() => assertDecodeWorkerPeImports(delayForbidden)).toThrow(/forbidden NVIDIA\/CUDA/);
    }
  });

  it("rejects FFmpeg imports leaking into non-decode binaries", () => {
    const clean = buildSyntheticPe64({ regular: ["KERNEL32.dll", "d3d11.dll"] });
    expect(assertNoFfmpegImports(clean, "tungstn-video-worker.exe")).toEqual(["KERNEL32.dll", "d3d11.dll"]);

    const leaked = buildSyntheticPe64({
      regular: ["KERNEL32.dll"],
      delayLoad: ["avcodec-62.dll"],
    });
    expect(() => assertNoFfmpegImports(leaked, "tungstn-video-worker.exe")).toThrow(
      /unexpected FFmpeg PE imports detected outside decode worker/,
    );
  });

  it("audits staged native-video-ffmpeg directory layout, DLLs, and GPL metadata", () => {
    const { dir, binDir } = createValidStagedResources();
    const result = auditWindowsFfmpegDirectory(dir);
    expect(result.binDir).toBe(binDir);
    expect(result.dlls).toEqual(["avcodec-62.dll", "avutil-60.dll"]);
  });

  it("rejects empty, missing, unexpected, or nonfree-configured FFmpeg DLL staging", () => {
    const emptyDllCase = createValidStagedResources();
    writeFileSync(path.join(emptyDllCase.binDir, "avcodec-62.dll"), Buffer.alloc(0));
    expect(() => auditWindowsFfmpegDirectory(emptyDllCase.dir)).toThrow(/empty Windows FFmpeg DLL/);

    const extraDllCase = createValidStagedResources();
    writeFileSync(
      path.join(extraDllCase.binDir, "swscale-9.dll"),
      buildSyntheticPe64({ regular: ["KERNEL32.dll"] }),
    );
    expect(() => auditWindowsFfmpegDirectory(extraDllCase.dir)).toThrow(
      /unexpected file in native-video-ffmpeg\/bin: swscale-9\.dll/,
    );

    const cudaDllCase = createValidStagedResources({
      avcodecImports: ["avutil-60.dll", "nvcuda.dll", "KERNEL32.dll"],
    });
    expect(() => auditWindowsFfmpegDirectory(cudaDllCase.dir)).toThrow(/forbidden static NVIDIA\/CUDA/);

    const nonfreeCase = createValidStagedResources({
      manifestOverrides: {
        configure: ["--enable-gpl", "--enable-version3", "--disable-nonfree", "--enable-nonfree"],
      },
    });
    expect(() => auditWindowsFfmpegDirectory(nonfreeCase.dir)).toThrow(/must not enable nonfree/);
  });

  it("validates decode worker --build-info JSON fields", () => {
    const validInfo = {
      backend: "d3d11va",
      fallback_backend: "mf-d3d11",
      protocol: 2,
      d3d11va_compiled: true,
      ffmpeg_dlls_ready: true,
      ffmpeg_dll_dir: "C:\\app\\resources\\native-video-ffmpeg\\bin",
      ffmpeg: {
        version: "8.1.4-tungstn-win1",
        license: "GPL version 3 or later",
        configuration: "--toolchain=msvc --enable-gpl --enable-version3 --disable-nonfree --enable-d3d11va",
      },
    };

    expect(() =>
      assertDecodeBuildInfo(validInfo, {
        expectedProtocol: 2,
        expectedBinDir: "c:/app/resources/native-video-ffmpeg/bin/",
      }),
    ).not.toThrow();

    expect(() =>
      assertDecodeBuildInfo({ ...validInfo, backend: "mf-d3d11" }, { expectedProtocol: 2 }),
    ).toThrow(/expected d3d11va backend/);

    expect(() =>
      assertDecodeBuildInfo({ ...validInfo, d3d11va_compiled: false }, { expectedProtocol: 2 }),
    ).toThrow(/compiled with D3D11VA FFmpeg/);

    expect(() =>
      assertDecodeBuildInfo({ ...validInfo, ffmpeg_dlls_ready: false }, { expectedProtocol: 2 }),
    ).toThrow(/register private FFmpeg DLLs/);

    expect(() =>
      assertDecodeBuildInfo({ ...validInfo, ffmpeg: { ...validInfo.ffmpeg, version: "" } }),
    ).toThrow(/unexpected decode worker ffmpeg\.version/);

    expect(() =>
      assertDecodeBuildInfo(validInfo, {
        expectedProtocol: 2,
        expectedBinDir: "C:\\other\\target\\native-video-ffmpeg-windows\\bin",
      }),
    ).toThrow(/unexpected directory/);
  });
});
