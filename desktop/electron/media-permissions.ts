import type { BrowserWindow, Session } from "electron";
import { isTrustedAppPermissionRequest, type AppDocumentPolicy } from "./security";

export function registerAppMediaPermissions(
  session: Session,
  getMainWindow: () => BrowserWindow | null,
  policy: AppDocumentPolicy,
): void {
  session.setPermissionRequestHandler((sender, permission, callback, details) => {
    callback(
      (permission === "media" || permission === "display-capture") &&
      isTrustedAppPermissionRequest(sender, details, getMainWindow(), policy),
    );
  });
  session.setPermissionCheckHandler((sender, permission, _origin, details) => {
    return (permission === "media" || permission === "display-capture") &&
      isTrustedAppPermissionRequest(sender, details, getMainWindow(), policy);
  });
}
