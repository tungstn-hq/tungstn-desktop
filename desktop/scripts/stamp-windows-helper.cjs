const { readFileSync, writeFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

// Extra resources are signed during copy. Use the exact four-part fixed version
// that electron-builder will put in the NSIS VIProductVersion resource.
module.exports = function stampWindowsHelper({ electronPlatformName, packager }) {
  if (electronPlatformName !== "win32") return;
  const version = packager.appInfo.getVersionInWeirdWindowsForm();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(version) || version.split(".").some(part => Number(part) > 65535)) {
    throw new Error("Windows versions require four unsigned 16-bit components");
  }
  const file = path.resolve(packager.projectDir, "../target/release/tungstn-system-helper.exe");
  const builder = createRequire(require.resolve("electron-builder"));
  const { NtExecutable, NtExecutableResource, Resource } = createRequire(builder.resolve("app-builder-lib"))("resedit");
  const executable = NtExecutable.from(readFileSync(file));
  const resources = NtExecutableResource.from(executable);
  const versions = Resource.VersionInfo.fromEntries(resources.entries);
  if (!versions.length) versions.push(Resource.VersionInfo.create(1033, { fileType: 1 }, []));
  for (const info of versions) {
    info.setFileVersion(version);
    info.setProductVersion(version);
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(executable);
  writeFileSync(file, Buffer.from(executable.generate()));
};
