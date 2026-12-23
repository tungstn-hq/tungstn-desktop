import { getElectronApi } from "./electron-api";
import type { CommandPhase } from "@/core/commands/types";

const noopUnlisten = () => {};

export type ExternalAppCommand =
  | string
  | { id: string; phase?: CommandPhase };

export function onAppCommand(
  callback: (command: ExternalAppCommand) => void,
): () => void {
  return getElectronApi()?.onAppCommand?.(callback) ?? noopUnlisten;
}
