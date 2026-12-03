// Imports nothing from the app: it runs before any module captures `localStorage`.

/** Saved keys a pop-out never reads or writes through: the main window owns them. */
export const POP_OUT_HIDDEN_STORAGE_KEYS: ReadonlySet<string> = new Set([
  // Hard-coded: importing composerDraftStore here would capture the real storage first.
  "t3code:composer-drafts:v1",
]);

// The overlay's own writes, by overlay; null marks a removed key.
const overlayWrites = new WeakMap<Storage, Map<string, string | null>>();

/**
 * Reads fall through to `base` (so later writes by the main window show), writes stay in
 * memory, and `hiddenKeys` read as absent until written here.
 */
export function createOverlayStorage(base: Storage, hiddenKeys: ReadonlySet<string>): Storage {
  const writes = new Map<string, string | null>();
  const read = (key: string): string | null => {
    const written = writes.get(key);
    if (written !== undefined) return written;
    return hiddenKeys.has(key) ? null : base.getItem(key);
  };
  const keys = (): string[] => {
    const all = new Set<string>();
    for (let index = 0; index < base.length; index++) {
      const key = base.key(index);
      if (key !== null && !hiddenKeys.has(key)) all.add(key);
    }
    for (const [key, value] of writes) {
      if (value === null) all.delete(key);
      else all.add(key);
    }
    return [...all];
  };
  const overlay: Storage = {
    get length() {
      return keys().length;
    },
    key: (index) => keys()[index] ?? null,
    getItem: (key) => read(String(key)),
    setItem: (key, value) => {
      writes.set(String(key), String(value));
    },
    removeItem: (key) => {
      writes.set(String(key), null);
    },
    clear: () => {
      for (const key of keys()) writes.set(key, null);
    },
  };
  overlayWrites.set(overlay, writes);
  return overlay;
}

/** Drops an overlay's own writes, so every key reads from its base again. */
export function resetOverlayStorage(storage: Storage): void {
  overlayWrites.get(storage)?.clear();
}

/** In a pop-out, swaps `localStorage` for an overlay of the saved one; false elsewhere. */
export function installPopOutStorage(target: Window): boolean {
  if (target.t3PopOut?.windowKind !== "popout") return false;
  const overlay = createOverlayStorage(target.localStorage, POP_OUT_HIDDEN_STORAGE_KEYS);
  Object.defineProperty(target, "localStorage", { configurable: true, get: () => overlay });
  return true;
}
