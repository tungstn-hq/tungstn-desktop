type RendererElectronApi = Window["electronAPI"];

type WindowWithOptionalElectronApi = Window & {
  electronAPI?: RendererElectronApi;
};

export function getElectronApi(): RendererElectronApi | null {
  if (typeof window === "undefined") return null;
  return (window as WindowWithOptionalElectronApi).electronAPI ?? null;
}

export function requireElectronApi(apiName = "Electron API"): RendererElectronApi {
  const api = getElectronApi();
  if (!api) {
    throw new Error(`${apiName} is unavailable outside Electron`);
  }
  return api;
}

export function missingPlatformApiResult(apiName: string): {
  ok: false;
  reason: string;
} {
  return {
    ok: false,
    reason: `${apiName} is unavailable outside Electron`,
  };
}
