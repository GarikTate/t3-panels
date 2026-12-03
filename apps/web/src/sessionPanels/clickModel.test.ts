import { describe, expect, it } from "vite-plus/test";
import { type ClickLike, resolveClickOpenMode } from "./clickModel";

const plain = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, button: 0 };

describe("resolveClickOpenMode", () => {
  it.each<[string, ClickLike, "newpanel" | "useactive", "panel" | "replace" | "tab" | null]>([
    ["plain", plain, "newpanel", "panel"],
    ["plain", plain, "useactive", "replace"],
    ["shift", { ...plain, shiftKey: true }, "newpanel", "replace"],
    ["shift", { ...plain, shiftKey: true }, "useactive", "panel"],
    ["alt", { ...plain, altKey: true }, "newpanel", "tab"],
    ["alt", { ...plain, altKey: true }, "useactive", "tab"],
    ["alt+shift", { ...plain, altKey: true, shiftKey: true }, "newpanel", "tab"],
    ["ctrl", { ...plain, ctrlKey: true }, "newpanel", null],
    ["ctrl", { ...plain, ctrlKey: true }, "useactive", null],
    ["meta", { ...plain, metaKey: true }, "newpanel", null],
    ["meta", { ...plain, metaKey: true }, "useactive", null],
    ["middle button", { ...plain, button: 1 }, "newpanel", null],
    ["middle button", { ...plain, button: 1 }, "useactive", null],
    [
      "keyboard-like plain",
      { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false },
      "newpanel",
      "panel",
    ],
  ])("%s", (_name, event, linkMode, expected) => {
    expect(resolveClickOpenMode(event, linkMode)).toBe(expected);
  });
});
