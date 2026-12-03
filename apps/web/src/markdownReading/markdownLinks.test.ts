import { describe, expect, it } from "vite-plus/test";

import { isMarkdownFilePath, markdownLinkDestination } from "./markdownLinks";

describe("isMarkdownFilePath", () => {
  it.each([
    ["docs/notes.md", true],
    ["C:/Users/dev/Projects/demo/docs/PLAN.MD", true],
    ["/repo/README.markdown", true],
    ["notes.md/", true],
    ["src/app.ts", false],
    ["docs/notes.mdx", false],
    ["docs/md", false],
    ["docs/notes.md.bak", false],
  ])("%s", (path, expected) => {
    expect(isMarkdownFilePath(path)).toBe(expected);
  });
});

describe("markdownLinkDestination", () => {
  const markdown = { path: "docs/notes.md", windowAvailable: true, panelsOn: true };

  it("opens Markdown in its own window by default and in a panel when chosen", () => {
    expect(markdownLinkDestination({ ...markdown, mode: "window" })).toBe("window");
    expect(markdownLinkDestination({ ...markdown, mode: "panel" })).toBe("panel");
  });

  it("falls back to a panel, then the side viewer, where pop-out windows are unavailable", () => {
    const noWindow = { ...markdown, windowAvailable: false, mode: "window" } as const;
    expect(markdownLinkDestination(noWindow)).toBe("panel");
    expect(markdownLinkDestination({ ...noWindow, panelsOn: false })).toBe("side");
  });

  it("falls back to a window, then the side viewer, for New panel while panels are off", () => {
    const noPanels = { ...markdown, panelsOn: false, mode: "panel" } as const;
    expect(markdownLinkDestination(noPanels)).toBe("window");
    expect(markdownLinkDestination({ ...noPanels, windowAvailable: false })).toBe("side");
  });

  it("keeps the side viewer for every other file", () => {
    for (const mode of ["window", "panel"] as const)
      expect(markdownLinkDestination({ ...markdown, path: "src/app.ts", mode })).toBe("side");
  });
});
