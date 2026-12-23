import path from "path";

type SidecarPlatform = NodeJS.Platform;
type PathApi = typeof path.posix;

interface SidecarPathOptions {
  isDev: boolean;
  platform: SidecarPlatform;
  dirname: string;
  resourcesPath: string;
  sidecarBinaryName: string;
  macDevSidecarBundleName: string;
  macSidecarBundleName: string;
}

function pathApiForPlatform(platform: SidecarPlatform): PathApi {
  return platform === "win32" ? path.win32 : path.posix;
}

function isPathInside(baseDir: string, candidatePath: string, pathApi: PathApi): boolean {
  const base = pathApi.resolve(baseDir);
  const candidate = pathApi.resolve(candidatePath);
  const relative = pathApi.relative(base, candidate);
  return relative.length === 0 || (!relative.startsWith("..") && !pathApi.isAbsolute(relative));
}

export function assertPackagedSidecarPath(
  resourcesPath: string,
  sidecarPath: string,
  platform: SidecarPlatform,
): string {
  const pathApi = pathApiForPlatform(platform);
  if (!isPathInside(resourcesPath, sidecarPath, pathApi)) {
    throw new Error("Packaged sidecar path resolved outside process.resourcesPath");
  }
  return sidecarPath;
}

export function resolveSidecarPath(options: SidecarPathOptions): string {
  const pathApi = pathApiForPlatform(options.platform);

  if (options.isDev) {
    if (options.platform === "darwin") {
      return pathApi.join(
        options.dirname,
        "../../target/debug",
        options.macDevSidecarBundleName,
        "Contents/MacOS",
        options.sidecarBinaryName,
      );
    }
    return pathApi.join(options.dirname, "../../target/debug", options.sidecarBinaryName);
  }

  const sidecarPath = options.platform === "darwin"
    ? pathApi.join(
      options.resourcesPath,
      options.macSidecarBundleName,
      "Contents/MacOS",
      options.sidecarBinaryName,
    )
    : pathApi.join(options.resourcesPath, options.sidecarBinaryName);

  return assertPackagedSidecarPath(
    options.resourcesPath,
    sidecarPath,
    options.platform,
  );
}
