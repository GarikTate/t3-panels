import type { DesktopAppActivationRequest } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useRef } from "react";
import { toastManager } from "../ui/toast";

import { useOpenLocalWorkspace } from "../../hooks/useOpenLocalWorkspace";

function reportFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  console.error("Desktop activation failed", error);
  toastManager.add({
    type: "error",
    title: "Could not open desktop request",
    description: message,
  });
}

export function DesktopAppActivationCoordinator() {
  const openLocalWorkspace = useOpenLocalWorkspace();
  const queueRef = useRef(Promise.resolve());
  const activeNativeRef = useRef<{ requestId: string; controller: AbortController } | null>(null);
  const activation = window.desktopBridge?.appActivation;
  const ready = activation !== undefined && openLocalWorkspace.ready;

  const processRequest = useEffectEvent(
    async (request: DesktopAppActivationRequest, signal?: AbortSignal) =>
      openLocalWorkspace.open(request, signal),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop activation requests over the bridge and marks the renderer ready
  useEffect(() => {
    if (!ready || activation === undefined) return;

    let subscribed = true;
    const unsubscribe = activation.onRequest((request) => {
      const previous = activeNativeRef.current;
      if (previous !== null) {
        // The native broker is single-flight. A successor only cancels a predecessor the broker
        // has actually settled; two still-live deliveries keep their existing arrival order.
        void activation
          .isPending(previous.requestId)
          .then((pending) => {
            if (!pending && activeNativeRef.current === previous) previous.controller.abort();
          })
          .catch(reportFailure);
      }
      queueRef.current = queueRef.current.then(async () => {
        const active =
          request.type === "open-thread"
            ? { requestId: request.requestId, controller: new AbortController() }
            : null;
        activeNativeRef.current = active;
        try {
          if (!subscribed) active?.controller.abort();
          const response = await processRequest(request, active?.controller.signal);
          if (!response.ok && request.type !== "open-thread")
            reportFailure(new Error(response.message));
          await activation.complete(response);
        } finally {
          if (activeNativeRef.current === active) activeNativeRef.current = null;
        }
      });
      queueRef.current = queueRef.current.catch(reportFailure);
    });
    // Skip readiness if React runs cleanup before this subscription can receive requests.
    queueMicrotask(() => {
      if (subscribed) void activation.setReady(true).catch(reportFailure);
    });
    return () => {
      subscribed = false;
      activeNativeRef.current?.controller.abort();
      void activation.setReady(false).catch(reportFailure);
      unsubscribe();
    };
  }, [activation, ready]);

  return null;
}
