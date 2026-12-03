import { registerOpenFavoriteEditorCommand } from "../components/chat/OpenInPickerShortcut";
import { startHostFreezeToasts } from "../components/HostFreezeToastCoordinator";
import { startSlowRpcRequestToasts } from "../components/SlowRpcRequestToastCoordinator";
import { subscribeComposerDraftModelReconciliation } from "../composerDraftStore";
import { startWorkspaceFocus } from "../lib/workspaceFocus";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentShell } from "../state/shell";
import { environmentThreadShells, threadEnvironment } from "../state/threads";

/**
 * The pop-out's app-lifetime services beyond the shared ones `startAppServices` runs before it
 * returns early: only what one chat needs. Everything else stays main-window only.
 */
export function startPopOutServiceList(router: AppRouter): () => void {
  const disposers = [
    subscribeComposerDraftModelReconciliation({
      registry: appAtomRegistry,
      threadShellAtom: environmentThreadShells.threadShellAtom,
      threadRefsAtom: environmentThreadShells.threadRefsAtom,
      shellStateAtom: environmentShell.stateAtom,
      pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
    }),
    startWorkspaceFocus(router),
    registerOpenFavoriteEditorCommand(),
    startSlowRpcRequestToasts(),
    startHostFreezeToasts(),
  ];
  return () => {
    for (const dispose of disposers) dispose();
  };
}

/** Pop-out services live as long as the page, as the main window's do. */
export function startPopOutServices(router: AppRouter): AppRouter {
  startPopOutServiceList(router);
  return router;
}
