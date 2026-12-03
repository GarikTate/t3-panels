import type { MarkdownOpenMode } from "../sessionPanels/store";

export function isMarkdownFilePath(path: string): boolean {
  return /\.(?:md|markdown)$/i.test(path.replace(/\/+$/, ""));
}

/** Where a clicked file link opens: upstream's side viewer, its own window, or a file panel. */
export function markdownLinkDestination(input: {
  readonly path: string;
  /** This window can open pop-outs (the desktop main window, Pop-out windows on, a local chat). */
  readonly windowAvailable: boolean;
  readonly panelsOn: boolean;
  readonly mode: MarkdownOpenMode;
}): "side" | "window" | "panel" {
  if (!isMarkdownFilePath(input.path)) return "side";
  const [first, second] =
    input.mode === "window" ? (["window", "panel"] as const) : (["panel", "window"] as const);
  const available = { window: input.windowAvailable, panel: input.panelsOn };
  if (available[first]) return first;
  return available[second] ? second : "side";
}
