// Loaded only for a distribution installer. Ordinary packages carry no update authority.
const { buildDesktopReleaseConfig } = require("./desktop-release-config-builder.cjs");

module.exports = buildDesktopReleaseConfig();
