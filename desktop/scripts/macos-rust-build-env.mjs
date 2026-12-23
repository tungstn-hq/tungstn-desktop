import { execFileSync } from "node:child_process";

export function rustBuildEnvironment(
  environment = process.env,
  platform = process.platform,
) {
  const buildEnvironment = { ...environment };
  if (platform !== "darwin") return buildEnvironment;

  const sdkRoot = environment.SDKROOT?.trim() || xcrun([
    "--sdk",
    "macosx",
    "--show-sdk-path",
  ]);
  buildEnvironment.CXX =
    environment.CXX?.trim() || xcrun(["--sdk", "macosx", "--find", "clang++"]);
  buildEnvironment.SDKROOT = sdkRoot;

  const existingFlags = environment.CXXFLAGS?.trim();
  buildEnvironment.CXXFLAGS = hasSysrootFlag(existingFlags)
    ? existingFlags
    : [existingFlags, "-isysroot", sdkRoot].filter(Boolean).join(" ");
  return buildEnvironment;
}

function hasSysrootFlag(flags) {
  return flags?.includes("-isysroot") || flags?.includes("--sysroot");
}

function xcrun(args) {
  return execFileSync("/usr/bin/xcrun", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}
