interface RendererNavigationDetails {
  isMainFrame: boolean;
  isSameDocument: boolean;
}

export function startsRendererDocument(
  details: RendererNavigationDetails,
): boolean {
  return details.isMainFrame && !details.isSameDocument;
}

export function shouldMonitorRendererStartup(
  details: RendererNavigationDetails,
  isDev: boolean,
  rendererReady: boolean,
): boolean {
  if (!startsRendererDocument(details)) return false;
  return !isDev || !rendererReady;
}
