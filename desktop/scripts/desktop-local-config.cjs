"use strict";

const pkg = require("../package.json");
const { packagedFiles } = require("./packaged-files.cjs");

module.exports = {
  ...pkg.build,
  files: packagedFiles(),
};
