import path from "node:path";

export function imagePreparationEnvironment(
  isDev: boolean,
  userDataPath: string,
): NodeJS.ProcessEnv {
  return {
    TUNGSTN_IMAGE_TOOLS_DIR: isDev
      ? path.join(__dirname, "../../target/debug/image-tools")
      : path.join(process.resourcesPath, "image-tools"),
    TUNGSTN_IMAGE_STAGING_DIR: path.join(userDataPath, "image-preparation"),
  };
}
