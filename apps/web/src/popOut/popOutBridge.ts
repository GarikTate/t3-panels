// Imports nothing that touches `localStorage`, so any module may import it before the overlay.
import {
  POP_OUT_FILE_SEARCH_PARAM,
  type ScopedThreadRef,
  type T3PopOutBridge,
} from "@t3tools/contracts";

declare global {
  interface Window {
    t3PopOut?: T3PopOutBridge;
  }
}

/** Read at call time: the desktop preload sets the window kind before any app script. */
export function isPopOutWindow(): boolean {
  return typeof window !== "undefined" && window.t3PopOut?.windowKind === "popout";
}

/** A file window's file, from its route's raw search string; null in a chat window. */
export function readPopOutFilePath(searchStr: string): string | null {
  return new URLSearchParams(searchStr).get(POP_OUT_FILE_SEARCH_PARAM) || null;
}

// Electron's prefix, then the remote error's own "<Name>Error: " tag.
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']*':\s*(?:\w*Error:\s*)?/u;

/** A desktop failure's message without Electron's IPC prefix and the error's tag. */
export function popOutErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(IPC_ERROR_PREFIX, "").trim()
    : String(error);
}

/** Opens `url` in the main window's preview for that chat; failures show as a toast. */
export async function forwardPreviewToMainWindow(
  threadRef: ScopedThreadRef,
  url: string,
): Promise<void> {
  try {
    const bridge = window.t3PopOut;
    if (!bridge) throw new Error("The pop-out bridge is unavailable.");
    await bridge.openPreviewInMain({
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      url,
    });
  } catch (error) {
    console.error("Could not forward a preview link to the main window.", error);
    const message = popOutErrorMessage(error);
    // Loaded here: the toast module reaches the composer draft store, which reads localStorage.
    const { toastManager } = await import("../components/ui/toast");
    toastManager.add({
      type: "error",
      title: "Could not open the link in the main window",
      ...(message === "" ? {} : { description: message }),
    });
  }
}
