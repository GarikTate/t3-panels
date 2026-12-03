import type { EnvironmentId, PopOutWindowKind, ScopedThreadRef } from "@t3tools/contracts";

import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { hostEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { popOutErrorMessage } from "./popOutBridge";
import { readPopOutWindowsEnabled } from "./popOutSettings";

export function popOutAvailable(input: {
  readonly windowKind: PopOutWindowKind | undefined;
  readonly enabled: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly threadEnvironmentId: EnvironmentId;
}): boolean {
  return (
    input.windowKind === "main" &&
    input.enabled &&
    input.primaryEnvironmentId !== null &&
    input.primaryEnvironmentId === input.threadEnvironmentId
  );
}

export function canOpenThreadInPopOut(threadRef: ScopedThreadRef): boolean {
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  // The desktop opens only its host environment's chats; a primary it does not host (WSL) is out.
  const hosted = primaryEnvironmentId === appAtomRegistry.get(hostEnvironmentIdAtom);
  return popOutAvailable({
    windowKind: window.t3PopOut?.windowKind,
    enabled: readPopOutWindowsEnabled(),
    primaryEnvironmentId: hosted ? primaryEnvironmentId : null,
    threadEnvironmentId: threadRef.environmentId,
  });
}

/**
 * With `relativePath`, opens that file of the chat's workspace in its own window instead.
 * Resolves true when a window opened or came forward; failures are logged and shown as a toast.
 */
export async function openThreadInPopOut(
  threadRef: ScopedThreadRef,
  relativePath?: string,
): Promise<boolean> {
  try {
    const bridge = window.t3PopOut;
    if (!bridge) throw new Error("The pop-out bridge is unavailable.");
    const result = await bridge.open({
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      ...(relativePath === undefined ? {} : { relativePath }),
    });
    // A file falls back to a panel or the side viewer, so it needs no notice.
    if (result === "disabled" && relativePath === undefined) {
      toastManager.add({ type: "info", title: "Pop-out windows are turned off" });
    }
    return result !== "disabled";
  } catch (error) {
    console.error("Could not open a new window.", { threadRef, relativePath }, error);
    const message = popOutErrorMessage(error);
    toastManager.add({
      type: "error",
      title: "Could not open a new window",
      ...(message === "" ? {} : { description: message }),
    });
    return false;
  }
}
