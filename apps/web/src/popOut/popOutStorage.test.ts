import { describe, expect, it } from "vite-plus/test";

import { COMPOSER_DRAFT_STORAGE_KEY } from "../composerDraftStore";
import { createOverlayStorage, POP_OUT_HIDDEN_STORAGE_KEYS } from "./popOutStorage";

function memoryStorage(initial: Record<string, string>): Storage {
  const values = new Map(Object.entries(initial));
  return {
    get length() {
      return values.size;
    },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    clear: () => values.clear(),
  };
}

describe("createOverlayStorage", () => {
  it("keeps writes in memory, reads the base for everything else, and hides drafts", () => {
    const base = memoryStorage({ theme: "dark", "t3code:composer-drafts:v1": '{"draft":1}' });
    const overlay = createOverlayStorage(base, POP_OUT_HIDDEN_STORAGE_KEYS);
    expect(overlay.getItem("theme")).toBe("dark");
    expect(overlay.getItem("t3code:composer-drafts:v1")).toBeNull();
    overlay.setItem("theme", "light");
    overlay.setItem("panels", "x");
    overlay.removeItem("other");
    expect(base.getItem("theme")).toBe("dark");
    expect(base.getItem("panels")).toBeNull();
    expect(overlay.getItem("theme")).toBe("light");
    base.setItem("font", "inter"); // the main window writes after the pop-out opened
    expect(overlay.getItem("font")).toBe("inter");
  });

  it("hides the same draft key the composer store saves under", () => {
    expect(POP_OUT_HIDDEN_STORAGE_KEYS.has(COMPOSER_DRAFT_STORAGE_KEY)).toBe(true);
  });
});
