import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { expect, it } from "vitest";

const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
const root = path.dirname(builder.resolve("app-builder-lib/package.json"));
const template = name => readFileSync(path.join(root, "templates/nsis", name), "utf8");

it("uses the patched templates for machine replacement and confines legacy uninstall to an unelevated token", () => {
  const install = template("installSection.nsh");
  expect(install).toMatch(/\$installMode == "all"\s+!insertmacro tungstnBeginMachineInstall\s+\$\{else\}\s+!insertmacro tungstnRequireUserToken/);
  expect(install).not.toContain("uninstallOldVersion HKEY_CURRENT_USER");
  expect(template("include/installUtil.nsh")).toMatch(/Exch \$rootKey\s+!insertmacro tungstnRequireUserToken/);
  expect(install).toMatch(/!insertmacro installApplicationFiles\s+\$\{if\} \$installMode == "all"\s+!insertmacro tungstnCommitMachineInstall/);
  const buffers = template("include/installer.nsh");
  for (const line of buffers.split("\n").filter(line => line.includes("$LOCALAPPDATA"))) {
    expect(buffers).toContain('${if} $installMode != "all"\n' + line);
  }
});

it("publishes the protected native uninstall broker for machine installations", () => {
  const installer = template("include/installer.nsh");
  expect(installer).toContain('StrCpy $2 "$COMMONFILES64\\Tungstn\\tungstn-updater.exe"');
  expect(installer).toContain('StrCpy $0 "request-machine-remove"');
  expect(installer).toMatch(/\$installMode == "all"\s+File "\/oname=\$\{UNINSTALL_FILENAME\}" "[^"]*?tungstn-system-helper\.exe"\s+\$\{else\}\s+File "\/oname=\$\{UNINSTALL_FILENAME\}" "\$\{UNINSTALLER_OUT_FILE\}"/);
  const uninstaller = template("uninstaller.nsh");
  expect(uninstaller).toMatch(/Function un\.onInit\s+!insertmacro tungstnRequireUserToken\s+\$\{if\} \$\{isForAllUsers\}\s+SetErrorLevel 5\s+Quit/);
  expect(uninstaller).toContain("!insertmacro setInstallModePerUser");
  expect(uninstaller).not.toContain("!insertmacro initMultiUser");
  expect(template("multiUser.nsh")).not.toContain("!insertmacro UAC_RunElevated");
  expect(template("assistedInstaller.nsh").split("!insertmacro MUI_UNPAGE_WELCOME")[1].split("!insertmacro MUI_UNPAGE_INSTFILES")[0]).not.toContain("PAGE_INSTALL_MODE");
});

it("refuses elevation and /allusers in per-user-only NSIS builds when allowElevation is disabled", () => {
  const custom = readFileSync(path.join(import.meta.dirname, "../build/installer.nsh"), "utf8");
  expect(custom).toContain("!ifndef MULTIUSER_INSTALLMODE_ALLOW_ELEVATION");
  expect(custom).toMatch(/!macro preInit[\s\S]*\$\{if\} \$\{UAC_IsAdmin\}[\s\S]*SetErrorLevel 5[\s\S]*\$\{if\} \$\{isForAllUsers\}[\s\S]*SetErrorLevel 5/);
  expect(custom).toMatch(/!macro customInit[\s\S]*StrCpy \$hasPerMachineInstallation "0"[\s\S]*!insertmacro setInstallModePerUser/);
  expect(custom).toMatch(/!macro customInstallMode[\s\S]*StrCpy \$isForceCurrentInstall "1"/);
});
