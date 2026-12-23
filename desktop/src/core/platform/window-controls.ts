import { getElectronApi } from "./electron-api";

export function minimizeWindow(): void {
  getElectronApi()?.windowMinimize();
}

export function maximizeWindow(): void {
  getElectronApi()?.windowMaximize();
}

export function closeWindow(): void {
  getElectronApi()?.windowClose();
}
