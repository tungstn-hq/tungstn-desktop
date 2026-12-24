// Inspect the final distribution containers on their native runner before they leave the build job.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { load } from "js-yaml";
import release from "../shared/desktop-release.cjs";

const root = path.resolve(import.meta.dirname, "../..");
const dist = path.resolve(process.argv[2] || path.join(root, "desktop/dist"));
const out = path.resolve(process.argv[3] || path.join(root, "target/desktop-artifacts"));
const temp = mkdtempSync(path.join(os.tmpdir(), "tungstn-package-"));
const notices = path.join(temp, "notices");
const platform = process.platform;
const target = release.targets[platform];
const macSigningMode = release.readMacSigningMode(process.env.TUNGSTN_MAC_SIGNING_MODE);
const windowsSigningMode = release.readWindowsSigningMode(process.env.TUNGSTN_WINDOWS_SIGNING_MODE);
const expectedSigningMode = platform === "darwin"
  ? macSigningMode
  : platform === "win32"
    ? windowsSigningMode
    : "ed25519";
const expectedPublicKey = process.env.TUNGSTN_RELEASE_PUBLIC_KEY;
release.readPublicKey(expectedPublicKey);
const version = JSON.parse(readFileSync(path.join(root, "desktop/package.json"))).version;
const prefix = "Tungstn-" + version + "-";
const name = prefix + target.suffix;
const pkg = path.join(dist, name);
const builderRequire = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
const packagerRequire = createRequire(builderRequire.resolve("app-builder-lib"));
const asar = packagerRequire("@electron/asar");
const { getCurrentFuseWire, FuseV1Options } = packagerRequire("@electron/fuses");
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { encoding: "utf8", ...options });
const copyNotice = (from, to) => cpSync(from, path.join(notices, to), { recursive: true });
mkdirSync(notices);
mkdirSync(out, { recursive: true });

function assertMacPlistString(plistPath, key) {
  const value = run("plutil", ["-extract", key, "raw", "-expect", "string", plistPath]).trim();
  assert.ok(value.length > 0, `${plistPath} is missing non-empty ${key}`);
}

function nativeBinary(file) {
  assert.ok(statSync(file).size > 0, file);
  if (platform === "linux") {
    assert.match(run("file", ["-Lb", file]), /ELF 64-bit.*x86-64/);
    assert.ok(statSync(file).mode & 0o111, file);
  } else if (platform === "darwin") {
    run("lipo", [file, "-verify_arch", "arm64"]);
    const identity = spawnSync("codesign", ["-d", "--verbose=4", file], { encoding: "utf8" });
    assert.equal(identity.status, 0, file);
    if (macSigningMode === "developer-id") {
      assert.ok(identity.stderr.split("\n").includes("TeamIdentifier=" + process.env.APPLE_TEAM_ID), file);
    } else {
      assert.ok(identity.stderr.split("\n").includes("Signature=adhoc"), file);
    }
    run("codesign", ["--verify", "--strict", file]);
  } else {
    const data = readFileSync(file);
    assert.equal(data.toString("ascii", 0, 2), "MZ");
    assert.equal(data.readUInt16LE(data.readUInt32LE(60) + 4), 0x8664, file);
  }
}

function smokeNodeFuses(app) {
  const marker = path.join(temp, "node-mode-ran");
  const probe = "require('node:fs').writeFileSync(process.env.TUNGSTN_FUSE_MARKER, '1')";
  const child = spawnSync(app, ["--inspect=127.0.0.1:0", "-e", probe, "--", "--user-data-dir=" + path.join(temp, "fuse-profile")], {
    encoding: "utf8", timeout: 4000, killSignal: "SIGKILL",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", TUNGSTN_FUSE_MARKER: marker },
  });
  // A working app can keep running past the probe. Headless CI may exit during Chromium startup.
  if (child.error && child.error.code !== "ETIMEDOUT") throw child.error;
  assert.ok(!existsSync(marker), "Packaged executable evaluated a Node command");
  assert.doesNotMatch(child.stdout + child.stderr, /Debugger listening on ws:/, "Packaged executable accepted --inspect");
}

async function inspectResources(resources, app) {
  const fuses = await getCurrentFuseWire(app);
  assert.equal(fuses.version, "1");
  for (const [option, enabled] of Object.entries({
    GrantFileProtocolExtraPrivileges: false, RunAsNode: false, EnableNodeOptionsEnvironmentVariable: false, EnableNodeCliInspectArguments: false,
    OnlyLoadAppFromAsar: true, EnableCookieEncryption: true, EnableEmbeddedAsarIntegrityValidation: platform !== "linux",
  })) {
    assert.equal(fuses[FuseV1Options[option]], (enabled ? "1" : "0").charCodeAt(0), option);
  }
  smokeNodeFuses(app);
  const archive = path.join(resources, "app.asar");
  const metadata = JSON.parse(asar.extractFile(archive, "package.json"));
  assert.equal(metadata.version, version);
  assert.equal(metadata.tungstnUpdate.platform, platform);
  assert.equal(metadata.tungstnUpdate.arch, process.arch);
  assert.equal(metadata.tungstnUpdate.releasePublicKey, expectedPublicKey);
  assert.equal(metadata.tungstnUpdate.signingMode, expectedSigningMode);
  const config = load(readFileSync(path.join(resources, "app-update.yml"), "utf8"));
  assert.equal(config.provider, "github");
  assert.equal(config.owner + "/" + config.repo, process.env.TUNGSTN_RELEASE_REPOSITORY);
  assert.equal(metadata.tungstnUpdate.repository, process.env.TUNGSTN_RELEASE_REPOSITORY);
  assert.ok(!config.private && !config.token);
  assert.ok(asar.extractFile(archive, path.join("dist", "index.html")).length);
  assert.ok(asar.extractFile(archive, path.join("dist", "login-shader.html")).length);
  assert.ok(asar.extractFile(archive, path.join("dist", "screen-share-picker.html")).length);
  assert.ok(asar.extractFile(archive, path.join("electron-dist", "desktop-updates.js")).length);
  assert.ok(asar.extractFile(archive, path.join("electron-dist", "screen-share-picker-preload.js")).length);
  copyNotice(path.join(resources, "licenses"), "licenses");
  copyNotice(path.join(resources, "image-tools/licenses"), "image-tools/licenses");
  copyNotice(path.join(resources, "image-tools/provenance.json"), "image-tools/provenance.json");
  writeFileSync(path.join(notices, "chiptune3-LICENSE"), asar.extractFile(archive, path.join("dist", "chiptune3", "LICENSE")));
  writeFileSync(path.join(temp, "libopenmpt.mjs"), asar.extractFile(archive, path.join("dist", "chiptune3", "libopenmpt.worklet.js")));
  const suffix = platform === "win32" ? ".exe" : "";
  const imageTool = path.join(resources, "image-tools/bin/exiv2" + suffix);
  nativeBinary(imageTool);
  assert.match(run(imageTool, ["-V"]), /exiv2 0\.28\.9/);
  nativeBinary(app);
  nativeBinary(path.join(resources, "tungstn-media-presenter.node"));
  if (platform === "darwin") {
    assertMacPlistString(path.join(path.dirname(resources), "Info.plist"), "NSAudioCaptureUsageDescription");
    for (const [bundle, binary, id] of [["Tungstn Node", "tungstn-node", "node"], ["Tungstn System Helper", "tungstn-system-helper", "system-helper"]]) {
      const contents = path.join(resources, bundle + ".app/Contents");
      assert.equal(run("plutil", ["-extract", "CFBundleIdentifier", "raw", path.join(contents, "Info.plist")]).trim(), "chat.tungstn.desktop." + id);
      nativeBinary(path.join(contents, "MacOS", binary));
    }
    assertMacPlistString(path.join(resources, "Tungstn Node.app/Contents/Info.plist"), "NSAudioCaptureUsageDescription");
    nativeBinary(path.join(resources, "Tungstn Node.app/Contents/MacOS/tungstn-video-worker"));
    const mediaNotices = path.join(resources, "Tungstn Node.app/Contents/Resources/native-video-ffmpeg");
    if (existsSync(mediaNotices)) copyNotice(mediaNotices, "ffmpeg");
  } else {
    for (const binary of ["tungstn-node", "tungstn-system-helper", "tungstn-video-worker", "tungstn-video-decode-worker"]) {
      nativeBinary(path.join(resources, binary + suffix));
    }
  }
  if (platform === "linux") {
    const sharpAudit = path.join(resources, "tungstn-sharp-audit.so");
    nativeBinary(sharpAudit);
    assert.doesNotMatch(run("ldd", [sharpAudit]), /not found/);
    const ffmpeg = path.join(resources, "native-video-ffmpeg");
    for (const library of ["libavcodec.so", "libavutil.so", "libswscale.so"]) nativeBinary(path.join(ffmpeg, "lib", library));
    for (const file of readdirSync(ffmpeg).filter(name => name !== "lib")) copyNotice(path.join(ffmpeg, file), "ffmpeg/" + file);
    for (const binary of ["tungstn-node", "tungstn-video-worker", "tungstn-video-decode-worker"]) {
      assert.doesNotMatch(run("ldd", [path.join(resources, binary)]), /not found/);
    }
  } else if (platform === "win32") {
    copyNotice(path.join(resources, "image-tools/msvc-runtime.json"), "image-tools/msvc-runtime.json");
    if (windowsSigningMode === "authenticode") {
      const publishers = [].concat(config.publisherName);
      assert.ok(publishers.includes(process.env.TUNGSTN_WINDOWS_PUBLISHER));
      assert.equal(metadata.tungstnUpdate.publisher, process.env.TUNGSTN_WINDOWS_PUBLISHER);
    } else {
      assert.equal(metadata.tungstnUpdate.publisher, undefined);
      assert.equal(config.publisherName, undefined);
    }
    run(process.execPath, [path.join(import.meta.dirname, "check-windows-video-package.cjs"), resources]);
  }
  for (const parent of [path.dirname(resources), resources]) {
    for (const file of readdirSync(parent).filter(name => /^LICENSE(S?\.|$)/i.test(name))) {
      if (statSync(path.join(parent, file)).isFile()) copyNotice(path.join(parent, file), file);
    }
  }
  const electronNoticeDir = platform === "darwin" ? resources : path.dirname(resources);
  for (const [packagedName, noticeName] of [
    ["LICENSE.electron.txt", "LICENSE"],
    ["LICENSES.chromium.html", "LICENSES.chromium.html"],
  ]) {
    const source = path.join(electronNoticeDir, packagedName);
    assert.ok(statSync(source).size > 0, source);
    copyNotice(source, "electron/" + noticeName);
  }
}

function verifyNestedMacCode(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) { verifyNestedMacCode(file); continue; }
    if (!entry.isFile()) continue;
    const fd = openSync(file, "r");
    const magic = Buffer.alloc(4);
    try { readSync(fd, magic, 0, 4, 0); } finally { closeSync(fd); }
    if (!["feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "cafebabf"].includes(magic.toString("hex"))) continue;
    nativeBinary(file);
    const signature = spawnSync("codesign", ["-d", "--entitlements", "-", file], { encoding: "utf8" });
    assert.equal(signature.status, 0, file);
    assert.doesNotMatch(signature.stdout + signature.stderr, /disable-library-validation|allow-unsigned-executable-memory/, file);
  }
}

function verifyMacBundle(folder) {
  const bundle = path.join(folder, "Tungstn Desktop.app");
  run("codesign", ["--verify", "--deep", "--strict", bundle]);
  if (macSigningMode === "developer-id") {
    run("spctl", ["-a", "-t", "execute", bundle]);
    run("xcrun", ["stapler", "validate", bundle]);
  }
  return bundle;
}

function runWindowsUnelevated(executable, argLine) {
  const script = path.join(temp, "run-unelevated.ps1");
  const outFile = path.join(temp, "unelevated-" + randomUUID() + ".out");
  if (!existsSync(script)) {
    writeFileSync(script, [
      "param([Parameter(Mandatory=$true)][string]$Exe, [string]$ArgLine = '', [Parameter(Mandatory=$true)][string]$OutFile)",
      "$ErrorActionPreference = 'Stop'",
      "$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()",
      "if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {",
      "  $p = Start-Process -FilePath $Exe -ArgumentList $ArgLine -RedirectStandardOutput $OutFile -Wait -PassThru -NoNewWindow",
      "  exit $p.ExitCode",
      "}",
      "Add-Type -TypeDefinition @'",
      "using System;",
      "using System.Runtime.InteropServices;",
      "public static class TungstnLuaLauncher {",
      "  [StructLayout(LayoutKind.Sequential)] public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }",
      "  [StructLayout(LayoutKind.Sequential)] public struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }",
      "  [StructLayout(LayoutKind.Sequential)] public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }",
      "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct STARTUPINFOW {",
      "    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;",
      "    public int dwX; public int dwY; public int dwXSize; public int dwYSize;",
      "    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;",
      "    public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;",
      "    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;",
      "  }",
      "  [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION {",
      "    public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;",
      "  }",
      "  [DllImport(\"kernel32.dll\")] static extern IntPtr GetCurrentProcess();",
      "  [DllImport(\"kernel32.dll\", SetLastError = true)] static extern bool CloseHandle(IntPtr h);",
      "  [DllImport(\"kernel32.dll\", SetLastError = true)] static extern IntPtr LocalFree(IntPtr h);",
      "  [DllImport(\"kernel32.dll\", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);",
      "  [DllImport(\"kernel32.dll\", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);",
      "  [DllImport(\"kernel32.dll\", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint creation, uint flags, IntPtr template);",
      "  [DllImport(\"advapi32.dll\", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);",
      "  [DllImport(\"advapi32.dll\", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr existing, uint flags, uint disableCount, IntPtr disableSids, uint deleteCount, IntPtr deletePrivs, uint restrictCount, IntPtr restrictSids, out IntPtr restricted);",
      "  [DllImport(\"advapi32.dll\", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSidToSidW(string s, out IntPtr sid);",
      "  [DllImport(\"advapi32.dll\")] static extern uint GetLengthSid(IntPtr sid);",
      "  [DllImport(\"advapi32.dll\", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int infoClass, IntPtr info, uint len);",
      "  [DllImport(\"advapi32.dll\", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUserW(IntPtr token, string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref STARTUPINFOW si, out PROCESS_INFORMATION pi);",
      "  public static int Run(string exe, string cmdLine, string cwd, string outFile) {",
      "    IntPtr tok = IntPtr.Zero, lua = IntPtr.Zero, sid = IntPtr.Zero, buf = IntPtr.Zero, outHandle = new IntPtr(-1);",
      "    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();",
      "    try {",
      "      if (!OpenProcessToken(GetCurrentProcess(), 0x018Bu, out tok)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
      "      if (!CreateRestrictedToken(tok, 0x4u, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out lua)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
      "      if (!ConvertStringSidToSidW(\"S-1-16-8192\", out sid)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
      "      TOKEN_MANDATORY_LABEL tml = new TOKEN_MANDATORY_LABEL { Label = new SID_AND_ATTRIBUTES { Sid = sid, Attributes = 0x20u } };",
      "      int len = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL)) + (int)GetLengthSid(sid);",
      "      buf = Marshal.AllocHGlobal(len);",
      "      Marshal.StructureToPtr(tml, buf, false);",
      "      if (!SetTokenInformation(lua, 25, buf, (uint)len)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
      "      SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };",
      "      outHandle = CreateFileW(outFile, 0x40000000u, 7u, ref sa, 2u, 0x80u, IntPtr.Zero);",
      "      if (outHandle == new IntPtr(-1)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
      "      STARTUPINFOW si = new STARTUPINFOW { cb = Marshal.SizeOf(typeof(STARTUPINFOW)), dwFlags = 0x100, hStdOutput = outHandle, hStdError = outHandle };",
      "      if (!CreateProcessAsUserW(lua, exe, cmdLine, IntPtr.Zero, IntPtr.Zero, true, 0x08000000u, IntPtr.Zero, cwd, ref si, out pi)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
      "      if (WaitForSingleObject(pi.hProcess, 240000u) != 0u) throw new TimeoutException(\"Unelevated process timed out\");",
      "      uint code; if (!GetExitCodeProcess(pi.hProcess, out code)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());",
      "      return unchecked((int)code);",
      "    } finally {",
      "      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);",
      "      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);",
      "      if (outHandle != new IntPtr(-1)) CloseHandle(outHandle);",
      "      if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);",
      "      if (sid != IntPtr.Zero) LocalFree(sid);",
      "      if (lua != IntPtr.Zero) CloseHandle(lua);",
      "      if (tok != IntPtr.Zero) CloseHandle(tok);",
      "    }",
      "  }",
      "}",
      "'@",
      "$cmd = '\"' + $Exe + '\"' + $(if ($ArgLine) { ' ' + $ArgLine } else { '' })",
      "exit [TungstnLuaLauncher]::Run($Exe, $cmd, [System.IO.Path]::GetDirectoryName($Exe), $OutFile)",
    ].join("\n"));
  }
  const result = spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Exe", executable, "-ArgLine", argLine, "-OutFile", outFile,
  ], { encoding: "utf8", timeout: 260000 });
  const captured = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
  try { rmSync(outFile, { force: true, maxRetries: 3 }); } catch { /* Best-effort temp log cleanup under Windows AV scanning. */ }
  return { ...result, stdout: captured || result.stdout };
}

if (platform === "linux") {
  nativeBinary(pkg);
  run(pkg, ["--appimage-extract"], { cwd: temp, stdio: "ignore" });
  const image = path.join(temp, "squashfs-root");
  const entry = readFileSync(path.join(image, "tungstn-desktop.desktop"), "utf8");
  assert.match(entry, /^Exec=AppRun --enable-sandbox %U$/m);
  assert.ok(!entry.includes("--no-sandbox"));
  await inspectResources(path.join(image, "resources"), path.join(image, "tungstn-desktop"));
} else if (platform === "win32") {
  const verifier = path.join(dist, "win-unpacked/resources/tungstn-system-helper.exe");
  const reg = path.join(process.env.SystemRoot, "System32/reg.exe");
  const appKey = "Software\\e64b67b1-7f99-58a3-89b3-06a7b2c47917";
  const uninstallKey = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\e64b67b1-7f99-58a3-89b3-06a7b2c47917";
  const hkcu = "HKCU\\";
  const hklm = "HKLM\\";
  const stash = path.join(process.env.LOCALAPPDATA, "tungstn-desktop-updater", "installer.exe");
  const nsis = args => spawnSync(pkg, args, { timeout: 240000, windowsVerbatimArguments: true });

  if (windowsSigningMode === "ed25519") {
    assert.ok(statSync(pkg).size > 0, pkg);
    const pkgBytes = readFileSync(pkg);
    assert.equal(pkgBytes.toString("ascii", 0, 2), "MZ", pkg);
    const peOffset = pkgBytes.readUInt32LE(60);
    assert.equal(pkgBytes.toString("ascii", peOffset, peOffset + 4), "PE\0\0", pkg);
    // NSIS produces a 32-bit x86 (0x014c) installer stub that unpacks the x64 app verified in inspectResources().
    assert.ok([0x014c, 0x8664].includes(pkgBytes.readUInt16LE(peOffset + 4)), pkg);
    const pkgSha512 = createHash("sha512").update(pkgBytes).digest("base64");
    const sameVersionRequest = Buffer.from(JSON.stringify({
      file: pkg,
      sha512: pkgSha512,
      size: pkgBytes.length,
      restart: false,
    })).toString("base64");
    const tamperedHashRequest = Buffer.from(JSON.stringify({
      file: pkg,
      sha512: createHash("sha512").update("wrong").digest("base64"),
      size: pkgBytes.length,
      restart: false,
    })).toString("base64");
    const dummyPublisher = "CN=Tungstn, O=Tungstn, C=US";
    assert.equal(spawnSync(verifier, ["verify-package", pkg, dummyPublisher]).status, 1, "Authenticode verify-package must fail on unsigned package");
    assert.equal(spawnSync(verifier, ["verify-update", pkg, dummyPublisher]).status, 1, "Authenticode verify-update must fail on unsigned package");
    const machineRefusal = spawnSync(verifier, ["request-machine-update", sameVersionRequest], { encoding: "utf8" });
    assert.equal(machineRefusal.status, 1, "Unsigned helper must refuse machine updates");
    assert.match(machineRefusal.stdout, /Authenticode-signed helper/, "Machine update must fail on unsigned-helper check");
    const elevatedUserRefusal = spawnSync(verifier, ["install-user-update", sameVersionRequest], { encoding: "utf8" });
    assert.equal(elevatedUserRefusal.status, 1, "Elevated process must refuse user updates");
    assert.match(elevatedUserRefusal.stdout, /unelevated process/, "Elevated user update must fail on elevation check");
    const sameVersionResult = runWindowsUnelevated(verifier, "install-user-update " + sameVersionRequest);
    assert.equal(sameVersionResult.status, 1, "Same-version user update must be refused");
    assert.match(sameVersionResult.stdout, /must be newer than the installed version/, "Same-version check must reach PE version check (confirming is_own_binary_signed() == false)");
    const tamperedHashResult = runWindowsUnelevated(verifier, "install-user-update " + tamperedHashRequest);
    assert.equal(tamperedHashResult.status, 1, "Tampered-hash user update must be refused");
    assert.match(tamperedHashResult.stdout, /Update digest mismatch/, "Tampered hash must fail on SHA-512 verification");

    for (const hive of [hkcu, hklm]) {
      for (const key of [appKey, uninstallKey]) {
        assert.equal(spawnSync(reg, ["query", hive + key, "/reg:64"]).status, 1, "Qualification requires a fresh runner");
      }
    }
    assert.ok(!existsSync(stash), "Qualification requires an empty user updater cache");
    const personal = path.join(temp, "per-user-install");
    const profileDir = path.join(process.env.APPDATA, "Tungstn Desktop");
    assert.ok(!existsSync(profileDir), "Qualification requires a fresh userData profile directory");
    mkdirSync(profileDir, { recursive: true });
    const profileMarker = path.join(profileDir, "profile.txt");
    writeFileSync(profileMarker, "profile retained");

    try {
      assert.equal(nsis(["/S", "/allusers"]).status, 5, "Elevated /allusers must be refused in ed25519 mode");
      assert.equal(nsis(["/S", "/currentuser", "/D=" + personal]).status, 5, "Elevated /currentuser must be refused");
      assert.equal(runWindowsUnelevated(pkg, "/S /allusers").status, 5, "Unelevated /allusers must be refused in ed25519 mode");
      assert.equal(spawnSync(reg, ["query", hklm + appKey, "/reg:64"]).status, 1);

      assert.equal(runWindowsUnelevated(pkg, "/S /currentuser /D=" + personal).status, 0, "Per-user silent install failed");
      assert.ok(run(reg, ["query", hkcu + appKey, "/v", "InstallLocation", "/reg:64"]).includes(personal));
      assert.equal(spawnSync(reg, ["query", hklm + appKey, "/reg:64"]).status, 1);
      const userUninstaller = path.join(personal, "Uninstall Tungstn Desktop.exe");
      assert.ok(existsSync(userUninstaller));
      assert.ok(run(reg, ["query", hkcu + uninstallKey, "/v", "QuietUninstallString", "/reg:64"]).includes("/currentuser /S"));
      await inspectResources(path.join(personal, "resources"), path.join(personal, "Tungstn Desktop.exe"));

      // Re-run silent per-user upgrade into the registered HKCU directory and confirm profile preservation.
      assert.equal(runWindowsUnelevated(pkg, "/S /currentuser --updated").status, 0, "Per-user silent upgrade failed");
      assert.equal(readFileSync(profileMarker, "utf8"), "profile retained");
      assert.ok(run(reg, ["query", hkcu + appKey, "/v", "InstallLocation", "/reg:64"]).includes(personal));
      assert.equal(spawnSync(reg, ["query", hklm + appKey, "/reg:64"]).status, 1);

      // Run silent per-user uninstaller and confirm clean removal.
      assert.equal(runWindowsUnelevated(userUninstaller, "/currentuser /S").status, 0, "Per-user silent uninstall failed");
      const deadline = Date.now() + 30000;
      while ((existsSync(personal) || spawnSync(reg, ["query", hkcu + appKey, "/reg:64"]).status === 0) && Date.now() < deadline) {
        await delay(100);
      }
      assert.ok(!existsSync(personal), "Per-user uninstall did not remove installation directory");
      for (const key of [appKey, uninstallKey]) {
        assert.equal(spawnSync(reg, ["query", hkcu + key, "/reg:64"]).status, 1);
        assert.equal(spawnSync(reg, ["query", hklm + key, "/reg:64"]).status, 1);
      }
      assert.equal(readFileSync(profileMarker, "utf8"), "profile retained");
    } finally {
      for (const key of [appKey, uninstallKey]) {
        spawnSync(reg, ["delete", hkcu + key, "/f", "/reg:64"]);
      }
      rmSync(profileDir, { recursive: true, force: true });
      rmSync(path.dirname(stash), { recursive: true, force: true });
    }
  } else {
  const publisher = process.env.TUNGSTN_WINDOWS_PUBLISHER;
  assert.ok(release.fullWindowsPublisher(publisher));
  run(verifier, ["verify-package", pkg, publisher]);
  assert.equal(spawnSync(verifier, ["verify-update", pkg, publisher]).status, 1, "Same-version update must be refused");
  assert.equal(spawnSync(verifier, ["verify-package", pkg, "CN=Tungstn"]).status, 1);
  assert.equal(spawnSync(verifier, ["verify-package", verifier, publisher]).status, 1);
  const changed = path.join(temp, "changed-installer.exe");
  const tampered = readFileSync(pkg);
  tampered[1] ^= 1;
  writeFileSync(changed, tampered);
  assert.equal(spawnSync(verifier, ["verify-package", changed, publisher]).status, 1);
  // The protected signing runner is disposable and elevated. Preserve a
  // coexisting per-user registration throughout a real machine install and upgrade.
  const install = path.join(process.env.ProgramW6432 || process.env.ProgramFiles, "Tungstn Desktop");
  for (const hive of [hkcu, hklm]) {
    for (const key of [appKey, uninstallKey]) {
      assert.equal(spawnSync(reg, ["query", hive + key, "/reg:64"]).status, 1, "Qualification requires a fresh runner");
    }
  }
  assert.ok(!existsSync(install), "Qualification requires an empty machine installation");
  const personal = path.join(temp, "existing-user-install");
  mkdirSync(personal);
  const marker = path.join(personal, "personal.txt");
  writeFileSync(marker, "personal install retained");
  assert.ok(!existsSync(stash), "Qualification requires an empty user updater cache");
  const invalidMachineTarget = path.join(temp, "invalid-machine-location");
  const register = (key, name, value) => run(reg, ["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f", "/reg:64"]);
  register(hkcu + appKey, "InstallLocation", personal);
  register(hkcu + uninstallKey, "UninstallString", '"'+path.join(personal, "absent-uninstaller.exe")+'"');
  try {
    assert.equal(nsis(["/S", "/currentuser", "/D=" + personal]).status, 5, "An elevated process must refuse per-user installation");
    assert.equal(nsis(["/S", "/allusers", "/D=" + invalidMachineTarget]).status, 5);
    assert.ok(!existsSync(invalidMachineTarget));
    mkdirSync(install);
    assert.equal(nsis(["/S", "/allusers"]).status, 5, "A foreign directory requires administrator migration");
    assert.equal(spawnSync(reg, ["query", hklm + appKey, "/reg:64"]).status, 1);
    rmdirSync(install);

    // Stop at the native commit boundary on a first installation. NSIS has not yet
    // published Apps & Features metadata. A full signed installer must be able to repair it.
    const transaction = "{" + randomUUID() + "}";
    const stage = path.join(path.dirname(install), ".tungstn-install-" + transaction);
    run(verifier, ["machine-maintenance", "begin", transaction]);
    mkdirSync(path.join(stage, "resources"));
    for (const name of ["Tungstn Desktop.exe", "resources/app.asar", "resources/tungstn-system-helper.exe"]) {
      // Create new files under the protected parent with its inheritable DACL.
      writeFileSync(path.join(stage, name), readFileSync(path.join(dist, "win-unpacked", name)), { flag: "wx" });
    }
    run(verifier, ["machine-maintenance", "commit", transaction]);
    const broker = path.join(process.env.CommonProgramW6432 || process.env.CommonProgramFiles, "Tungstn", "tungstn-updater.exe");
    const directUninstaller = path.join(install, "Uninstall Tungstn Desktop.exe");
    assert.ok(existsSync(broker));
    assert.ok(run(reg, ["query", hklm + appKey, "/v", "InstallLocation", "/reg:64"]).includes(install));
    assert.equal(spawnSync(reg, ["query", hklm + uninstallKey, "/reg:64"]).status, 1);
    assert.equal(nsis(["/S", "/allusers"]).status, 0);
    // Neither registration executes a legacy uninstaller during replacement.
    register(hklm + uninstallKey, "UninstallString", '"'+path.join(install, "absent-legacy-uninstaller.exe")+'"');
    const obsolete = path.join(install, "obsolete-release-file");
    writeFileSync(obsolete, "previous release");
    assert.equal(nsis(["/S", "/allusers", "--updated"]).status, 5);
    assert.ok(existsSync(obsolete), "Rejected upgrade changed the installed application");
    assert.equal(nsis(["/S", "/allusers"]).status, 0, "Explicit reinstall repairs this release");
    assert.ok(!existsSync(obsolete));
    assert.ok(existsSync(path.join(install, "resources", "app.asar")));
    assert.equal(readFileSync(marker, "utf8"), "personal install retained");
    assert.ok(run(reg, ["query", hkcu + appKey, "/v", "InstallLocation", "/reg:64"]).includes(personal));
    assert.ok(run(reg, ["query", hkcu + uninstallKey, "/v", "UninstallString", "/reg:64"]).includes("absent-uninstaller.exe"));
    assert.ok(!existsSync(stash), "Machine setup wrote a per-user update cache");
    await inspectResources(path.join(install, "resources"), path.join(install, "Tungstn Desktop.exe"));
    const uninstallCommand = (name, args) => {
      const value = run(reg, ["query", hklm + uninstallKey, "/v", name, "/reg:64"]);
      assert.equal(value.split("REG_SZ").at(-1).trim(), '"' + broker + '" ' + args.join(" "));
    };
    const assertRemoved = async () => {
      const deadline = Date.now() + 30000;
      while ((existsSync(install) || existsSync(broker)) && Date.now() < deadline) await delay(100);
      assert.ok(!existsSync(install) && !existsSync(broker), "Machine uninstall did not retire its protected files");
      for (const key of [appKey, uninstallKey]) {
        assert.equal(spawnSync(reg, ["query", hklm + key, "/reg:64"]).status, 1);
        assert.equal(spawnSync(reg, ["query", hkcu + key, "/reg:64"]).status, 0);
      }
      assert.equal(readFileSync(marker, "utf8"), "personal install retained");
      assert.ok(!existsSync(stash));
    };
    uninstallCommand("UninstallString", ["request-machine-remove"]);
    uninstallCommand("QuietUninstallString", ["request-machine-remove", "/S"]);
    run(broker, ["request-machine-remove", "/S"]);
    await assertRemoved();
    assert.equal(nsis(["/S", "/allusers"]).status, 0);
    assert.ok(readFileSync(directUninstaller).equals(readFileSync(verifier)), "The direct uninstaller must be the signed native broker");
    run(directUninstaller, ["/allusers", "/S"]);
    await assertRemoved();
  } finally {
    for (const key of [appKey, uninstallKey]) run(reg, ["delete", hkcu + key, "/f", "/reg:64"]);
  }
  }
} else {
  const dmg = pkg.replace(/\.zip$/, ".dmg");
  if (macSigningMode === "developer-id") {
    run("xcrun", ["notarytool", "submit", dmg, "--wait", "--apple-id", process.env.APPLE_ID,
      "--team-id", process.env.APPLE_TEAM_ID, "--password", process.env.APPLE_APP_SPECIFIC_PASSWORD], { stdio: "inherit" });
    run("xcrun", ["stapler", "staple", dmg]);
    run("xcrun", ["stapler", "validate", dmg]);
    run("spctl", ["-a", "-t", "open", "--context", "context:primary-signature", dmg]);
  }
  run("ditto", ["-x", "-k", pkg, temp]);
  const bundle = verifyMacBundle(temp);
  const contents = path.join(bundle, "Contents");
  verifyNestedMacCode(contents);
  await inspectResources(path.join(contents, "Resources"), path.join(contents, "MacOS/Tungstn Desktop"));
  const mount = path.join(temp, "mounted");
  mkdirSync(mount);
  run("hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, dmg]);
  try {
    const mountedBundle = verifyMacBundle(mount);
    // All nested content on both sides is already verified against the sealed CodeResources envelope.
    for (const file of ["Contents/_CodeSignature/CodeResources", "Contents/MacOS/Tungstn Desktop"]) {
      assert.ok(readFileSync(path.join(mountedBundle, file)).equals(readFileSync(path.join(bundle, file))), file);
    }
  } finally { run("hdiutil", ["detach", mount]); }
  cpSync(dmg, path.join(out, path.basename(dmg)));
}

// The embedded OpenMPT WASM exports the license and credits for the exact build we ship.
const openmpt = await (await import(pathToFileURL(path.join(temp, "libopenmpt.mjs")).href)).default();
for (const name of ["library_version", "license", "credits"]) {
  const bytes = Buffer.from(name + "\0");
  const key = openmpt._malloc(bytes.length);
  openmpt.HEAPU8.set(bytes, key);
  const value = openmpt._openmpt_get_string(key);
  const text = openmpt.UTF8ToString(value);
  openmpt._openmpt_free_string(value);
  openmpt._free(key);
  assert.ok(text.length > 0);
  if (name === "library_version") assert.equal(text, "0.8.7+r25325.pkg");
  writeFileSync(path.join(notices, "openmpt-" + name + ".txt"), text);
}

function parsePython3Version(output) {
  const firstLine = String(output || "").split(/\r?\n/, 1)[0].trim();
  return /^Python 3\.\d+(?:\.\d\S*)?(?:\s|$)/.test(firstLine);
}

function probePython(cmd, args) {
  const result = spawnSync(cmd, [...args, "--version"], { encoding: "utf8" });
  if (result.error || result.status !== 0) return false;
  return parsePython3Version(result.stdout || result.stderr);
}

function resolvePython() {
  const configured = process.env.PYTHON?.trim();
  if (configured) {
    if (!probePython(configured, [])) {
      throw new Error(`PYTHON=${configured} is not a usable Python 3 interpreter`);
    }
    return { cmd: configured, args: [] };
  }
  const candidates = platform === "win32"
    ? [["python3", []], ["python", []], ["py", ["-3"]]]
    : [["python3", []], ["python", []]];
  for (const [cmd, args] of candidates) {
    if (probePython(cmd, args)) return { cmd, args };
  }
  if (platform === "win32" && process.env.PATH) {
    for (const exe of ["python3.exe", "python.exe"]) {
      for (const dir of process.env.PATH.split(path.delimiter).filter(Boolean)) {
        const candidate = path.join(dir, exe);
        if (existsSync(candidate) && probePython(candidate, [])) {
          return { cmd: candidate, args: [] };
        }
      }
    }
  }
  throw new Error("Python 3 was not found on PATH; install Python 3 or set PYTHON");
}

const files = [name, target.manifest];
if (platform !== "linux" || existsSync(pkg + ".blockmap")) files.push(name + ".blockmap");
for (const file of files) cpSync(path.join(dist, file), path.join(out, file));
const python = resolvePython();
run(python.cmd, [...python.args, path.join(import.meta.dirname, "collect-desktop-sources.py"), notices,
  path.join(out, "sources-and-notices-" + platform + "-" + process.arch + ".tar.gz")], { stdio: "inherit" });
