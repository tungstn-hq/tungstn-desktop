const { createRequire } = require("node:module");
const checkFonts = require("./check-username-fonts-package.cjs");
const builder = createRequire(require.resolve("electron-builder"));
const { FuseVersion, FuseV1Options } = createRequire(builder.resolve("app-builder-lib"))("@electron/fuses");

// electron-builder resolves the packaged binary for each platform before signing.
module.exports = async function afterPack(context) {
  await checkFonts(context);
  await context.packager.addElectronFuses(context, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: ["darwin", "win32"].includes(context.electronPlatformName),
  });
};
