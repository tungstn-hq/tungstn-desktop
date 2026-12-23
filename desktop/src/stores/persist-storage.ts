import type { StateStorage } from "zustand/middleware";

const inMemoryStorage: StateStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

export function getSafeLocalStorage(): StateStorage {
  if (typeof window === "undefined") return inMemoryStorage;
  const storage = window.localStorage as Partial<StateStorage> | undefined;
  if (
    storage &&
    typeof storage.getItem === "function" &&
    typeof storage.setItem === "function" &&
    typeof storage.removeItem === "function"
  ) {
    return storage as StateStorage;
  }
  return inMemoryStorage;
}
