import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { PopOutPreviewRequest } from "@t3tools/contracts";

import { openUrlInPreview } from "../browser/openFileInPreview";
import { toastManager } from "../components/ui/toast";
import { subscribeLocalStorageKey } from "../hooks/useLocalStorage";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { openSessionInPanels } from "../sessionPanels/openSession";
import { previewEnvironment } from "../state/preview";
import { popOutErrorMessage } from "./popOutBridge";
import { POP_OUT_WINDOWS_KEY, readPopOutWindowsEnabled } from "./popOutSettings";

let activeHost: (() => void) | null = null;

function failureToast(title: string, error: unknown) {
  const message = popOutErrorMessage(error);
  toastManager.add({ type: "error", title, ...(message === "" ? {} : { description: message }) });
}

async function openPreviewRequest(router: AppRouter, request: PopOutPreviewRequest) {
  try {
    const threadRef = scopeThreadRef(request.environmentId, request.threadId);
    if (!openSessionInPanels(threadRef)) {
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: request.environmentId, threadId: request.threadId },
      });
    }
    const result = await openUrlInPreview({
      threadRef,
      url: request.url,
      openPreview: (input) =>
        runAtomCommand(appAtomRegistry, previewEnvironment.open, input, {
          label: "pop-out preview",
          reportFailure: false,
        }),
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      throw squashAtomCommandFailure(result);
    }
  } catch (error) {
    console.error("Could not open a pop-out's link in the main window.", error);
    failureToast("Could not open the link", error);
  }
}

/** The main window's side of pop-outs: the desktop's on/off copy and preview links sent to it. */
export function startPopOutHost(router: AppRouter): () => void {
  const bridge = window.t3PopOut;
  if (bridge?.windowKind !== "main") return () => {};
  if (activeHost) return activeHost;
  const pushEnabled = () => {
    bridge.setEnabled(readPopOutWindowsEnabled()).catch((error: unknown) => {
      console.error("Could not tell the desktop the Pop-out windows setting.", error);
      failureToast("Could not update Pop-out windows", error);
    });
  };
  pushEnabled();
  const stopWatching = subscribeLocalStorageKey(POP_OUT_WINDOWS_KEY, pushEnabled);
  const stopListening = bridge.onPreviewRequest((request) => {
    void openPreviewRequest(router, request);
  });
  const dispose = () => {
    stopWatching();
    stopListening();
    if (activeHost === dispose) activeHost = null;
  };
  activeHost = dispose;
  return dispose;
}
