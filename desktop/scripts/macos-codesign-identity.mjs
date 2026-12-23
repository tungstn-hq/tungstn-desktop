import { spawnSync } from "node:child_process";
import releaseContract from "../shared/desktop-release.cjs";

export const defaultMacCodesignIdentity = "tungstn-codesign-certificate";

export function macCodesignIdentity({
  release = true,
  defaultIdentity = defaultMacCodesignIdentity,
  env = process.env,
} = {}) {
  const configuredIdentity =
    env.TUNGSTN_MAC_CODESIGN_IDENTITY?.trim() ||
    env.CSC_NAME?.trim();

  if (env.TUNGSTN_DISTRIBUTION_BUILD === "1") {
    const signingMode = releaseContract.readMacSigningMode(env.TUNGSTN_MAC_SIGNING_MODE);
    if (signingMode === "adhoc") {
      if (configuredIdentity !== "-") {
        throw new Error("The ad-hoc macOS distribution build requires TUNGSTN_MAC_CODESIGN_IDENTITY=-");
      }
      return "-";
    }
    if (!env.APPLE_TEAM_ID || !configuredIdentity?.startsWith("Developer ID Application: ")
      || !configuredIdentity.endsWith(`(${env.APPLE_TEAM_ID})`)) {
      throw new Error("The distribution build requires its Developer ID Application identity and team");
    }
    return configuredIdentity;
  }
  if (configuredIdentity) {
    return configuredIdentity;
  }

  if (!release) {
    return "-";
  }

  if (
    process.platform === "darwin" &&
    codesignIdentityExists(defaultIdentity)
  ) {
    return defaultIdentity;
  }

  console.info(
    `info: macOS code signing identity "${defaultIdentity}" was not found; using ad-hoc signing`,
  );
  return "-";
}

function codesignIdentityExists(identity) {
  if (identity === "-") {
    return true;
  }

  const result = spawnSync(
    "security",
    ["find-identity", "-v", "-p", "codesigning"],
    { encoding: "utf8" },
  );

  if (result.error || result.status !== 0) {
    return false;
  }

  return `${result.stdout}\n${result.stderr}`.includes(`"${identity}"`);
}
