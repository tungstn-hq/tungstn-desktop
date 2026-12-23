import type { EmergencyKitExportRequest, EmergencyKitExportResult } from "../../../electron/preload-api";
import { getElectronApi } from "./electron-api";

export async function exportEmergencyKit(
  request: Omit<EmergencyKitExportRequest, "operationId">,
  signal: AbortSignal,
): Promise<EmergencyKitExportResult> {
  if (signal.aborted) return { status: "cancelled" };
  const api = getElectronApi();
  if (!api?.exportEmergencyKit || !api.cancelEmergencyKitExport) return { status: "failed" };
  const operationId = crypto.randomUUID();
  const cancel = () => { void api.cancelEmergencyKitExport!(operationId).catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await api.exportEmergencyKit({ ...request, operationId });
    if (signal.aborted) return { status: "cancelled" };
    return result && ["completed", "cancelled", "failed"].includes(result.status)
      ? result : { status: "failed" };
  } catch {
    return { status: signal.aborted ? "cancelled" : "failed" };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
