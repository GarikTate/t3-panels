import type { ScopedThreadRef } from "@t3tools/contracts";

import { canOpenThreadInPopOut, openThreadInPopOut } from "../popOut/openInPopOut";
import { useRightPanelStore } from "../rightPanelStore";
import { openFileInPanels, sessionPanelsOn } from "../sessionPanels/openSession";
import { sessionPanelStore } from "../sessionPanels/store";
import { isMarkdownFilePath, markdownLinkDestination } from "./markdownLinks";

/** The chat file-link seam: true when this fork opened the link, false to use the side viewer. */
export function openMarkdownFileLink(
  threadRef: ScopedThreadRef,
  path: string,
  line?: number,
): boolean {
  const destination = markdownLinkDestination({
    path,
    windowAvailable: canOpenThreadInPopOut(threadRef),
    panelsOn: sessionPanelsOn(),
    mode: sessionPanelStore.getState().markdownOpen,
  });
  if (destination === "side") return false;
  if (destination === "panel") return openFileInPanels(threadRef, path);
  // The desktop can still refuse (its switch, a non-local chat) or fail; the file opens anyway.
  void openThreadInPopOut(threadRef, path).then((opened) => {
    if (!opened && !openFileInPanels(threadRef, path))
      useRightPanelStore.getState().openFile(threadRef, path, line);
  });
  return true;
}

/** A file opened from inside a file panel: Markdown stays in `here`, anything else goes to the side viewer. */
export function openFileFromMarkdownView(
  threadRef: ScopedThreadRef,
  path: string,
  here: (path: string) => void,
): void {
  if (isMarkdownFilePath(path)) {
    here(path);
    return;
  }
  useRightPanelStore.getState().openFile(threadRef, path);
}
