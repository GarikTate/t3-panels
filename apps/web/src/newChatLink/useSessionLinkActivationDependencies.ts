import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";

import type { DesktopAppActivationDependencies } from "../desktopAppActivation";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { openSessionInPanels } from "../sessionPanels/openSession";
import { readThreadShell } from "../state/entities";
import { orchestrationEnvironment } from "../state/orchestration";

/** The fork's session-link and new-chat-link activation dependencies (`archy-t3://` links). */
export function useSessionLinkActivationDependencies(): Pick<
  DesktopAppActivationDependencies,
  "resolveThread" | "openSessionInPanels" | "navigateToThread" | "isRequestPending"
> {
  const navigate = useNavigate();
  return {
    resolveThread: async (ref, signal) => {
      // The shell intentionally omits settled threads. Ask the durable lookup before mutation.
      const result = await executeAtomQuery(
        appAtomRegistry,
        orchestrationEnvironment.threadLinkMetadata({
          environmentId: ref.environmentId,
          input: { threadIds: [ref.threadId] },
        }),
        { refresh: true, reportFailure: false, signal },
      );
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      const metadata = result.value[ref.threadId];
      if (!metadata) return null;
      const projectId = metadata.projectId ?? readThreadShell(ref)?.projectId;
      return projectId ? { projectId } : null;
    },
    openSessionInPanels,
    isRequestPending: async (requestId) =>
      (await window.desktopBridge?.appActivation.isPending(requestId)) ?? false,
    navigateToThread: (ref) => navigate({ to: "/$environmentId/$threadId", params: ref }),
  };
}
