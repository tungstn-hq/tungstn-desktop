import { commands } from "../../generated/bindings";
import type { PreferenceValue } from "../types";

export async function getPreference(key: string): Promise<PreferenceValue> {
  return commands.getPreference(key);
}

export async function setPreference(
  key: string,
  value: PreferenceValue,
): Promise<void> {
  return commands.setPreference(key, value);
}
