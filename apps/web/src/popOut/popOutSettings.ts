import * as Schema from "effect/Schema";

import { readLocalStorageValue, useLocalStorage } from "../hooks/useLocalStorage";

export const POP_OUT_WINDOWS_KEY = "archy-t3:pop-out-windows";

export function readPopOutWindowsEnabled(): boolean {
  return readLocalStorageValue(POP_OUT_WINDOWS_KEY, true, Schema.Boolean);
}

export function usePopOutWindowsEnabled(): [boolean, (enabled: boolean) => void] {
  const [enabled, setEnabled] = useLocalStorage(POP_OUT_WINDOWS_KEY, true, Schema.Boolean);
  return [enabled, (value) => setEnabled(value)];
}
