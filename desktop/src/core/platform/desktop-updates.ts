import { useEffect, useState } from "react";
import type { DesktopUpdateMode, DesktopUpdateStatus, UpdateActivity } from "../../../electron/desktop-update-types";
import { getElectronApi, requireElectronApi } from "./electron-api";
import { openExternalUrl } from "./external";
export { isDesktopUpdateMode } from "../../../electron/desktop-update-types";

type UpdateView = Omit<DesktopUpdateStatus, "mode"> & { mode?: DesktopUpdateMode };

let activeUploads = 0;
export function trackAttachmentUpload() {
  activeUploads++;
  return () => { activeUploads--; };
}

export function useDesktopUpdateStatus() {
  const [status, setStatus] = useState<UpdateView>({ phase: "idle" });
  useEffect(() => {
    const api = getElectronApi()?.updates;
    if (!api) { setStatus({ phase: "unavailable", guidance: "installer" }); return; }
    let received = false;
    const unsubscribe = api.onStatus(value => { received = true; setStatus(value); });
    void api.status().then(value => { if (!received) setStatus(value); }).catch(() => {});
    return () => { received = true; unsubscribe(); };
  }, []);
  return status;
}

export function listenForUpdateReconnect() {
  const online = () => getElectronApi()?.updates?.online();
  window.addEventListener("online", online);
  return () => window.removeEventListener("online", online);
}
export function checkDesktopUpdate() { return getElectronApi()?.updates?.check(); }
export function setDesktopUpdateMode(mode: DesktopUpdateMode) { return requireElectronApi().updates.setMode(mode); }
export function restartToUpdate(activity: Omit<UpdateActivity, "transfer">) {
  return getElectronApi()?.updates?.restart({ ...activity, transfer: activeUploads > 0 });
}
export function openDesktopReleases() {
  const api = getElectronApi()?.updates;
  if (api) void api.openReleases();
  else openExternalUrl("https://github.com/tungstn-hq/tungstn-desktop/releases");
}
