import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { threadOperationFailure, useThreadActions } from "../hooks/useThreadActions";

/** Stars or unstars a sub-agent through its pin; unstarring skips the generic unpin confirm. */
export function useSetSubagentStarred() {
  const { pinThread, unpinThread } = useThreadActions();
  return async (threadRef: ScopedThreadRef, starred: boolean) => {
    // Checked here because skipping confirmAndUnpinThread also skips its permission check.
    const result =
      threadOperationFailure(threadRef) ??
      (await (starred ? pinThread(threadRef) : unpinThread(threadRef)));
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: starred ? "Failed to star sub-agent" : "Failed to unstar sub-agent",
        description: error instanceof Error ? error.message : "An error occurred.",
      }),
    );
  };
}
