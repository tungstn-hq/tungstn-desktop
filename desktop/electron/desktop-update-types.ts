export type UpdatePhase = "unavailable" | "idle" | "checking" | "current" | "downloading" | "ready" | "installing" | "error";
export type DesktopUpdateMode = "automatic" | "download-only" | "manual";
export function isDesktopUpdateMode(value: unknown): value is DesktopUpdateMode {
  return value === "automatic" || value === "download-only" || value === "manual";
}
export type InstallGuidance = "installer" | "applications" | "administrator" | "packageManager" | "development";
export interface DesktopUpdateStatus {
  mode: DesktopUpdateMode;
  phase: UpdatePhase;
  version?: string;
  percent?: number;
  guidance?: InstallGuidance;
  problem?: "download" | "install" | "paused";
}
export interface UpdateActivity { call: boolean; share: boolean; transfer: boolean }
export interface DesktopUpdateApi {
  status(): Promise<DesktopUpdateStatus>;
  setMode(mode: DesktopUpdateMode): Promise<void>;
  check(): Promise<void>;
  restart(activity: UpdateActivity): Promise<void>;
  online(): void;
  openReleases(): Promise<void>;
  onStatus(listener: (status: DesktopUpdateStatus) => void): () => void;
}
