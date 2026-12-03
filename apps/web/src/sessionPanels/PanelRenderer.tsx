import type { ScopedThreadRef } from "@t3tools/contracts";
import { useLayoutEffect, useState } from "react";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import { ThreadRouteView } from "../components/ThreadRouteView";
import ChatView from "../components/ChatView";
import { BackgroundThreadContext } from "../components/chat/backgroundThread";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  ComposerHandleContext,
  useComposerHandleContext,
  type ComposerHandleRef,
} from "../composerHandleContext";

function createComposerBridge() {
  let current: ChatComposerHandle | null = null;
  let owner: ComposerHandleRef | null = null;
  const ref: ComposerHandleRef = {
    get current() {
      return current;
    },
    set current(handle: ChatComposerHandle | null) {
      const previous = current;
      current = handle;
      if (owner && (handle !== null || owner.current === previous)) owner.current = handle;
    },
  };
  return {
    ref,
    setOwner(next: ComposerHandleRef | null) {
      if (owner === next) return;
      if (owner && owner.current === current) owner.current = null;
      owner = next;
      if (owner) owner.current = current;
    },
  };
}

/** A tab's renderer stays in one flat pool, independently of its group or slot. */
export function PanelRenderer({
  thread,
  focused,
  visible,
  modalOpen = false,
  prototype = false,
}: {
  readonly thread: ScopedThreadRef;
  readonly focused: boolean;
  readonly visible: boolean;
  readonly modalOpen?: boolean;
  readonly prototype?: boolean;
}) {
  const outerComposer = useComposerHandleContext();
  const [bridge] = useState(createComposerBridge);
  const draftId = useComposerDraftStore((store) => store.getDraftIdByRef(thread));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- transfers nullable composer registration to the focused palette owner
  useLayoutEffect(() => {
    bridge.setOwner(focused && !modalOpen ? outerComposer : null);
    return () => bridge.setOwner(null);
  }, [bridge, focused, modalOpen, outerComposer]);
  return (
    <ComposerHandleContext value={bridge.ref}>
      {prototype ? (
        <BackgroundThreadContext value={!focused}>
          <ChatView
            environmentId={thread.environmentId}
            threadId={thread.threadId}
            routeKind="server"
            panelPool
            visible={visible}
          />
        </BackgroundThreadContext>
      ) : (
        <ThreadRouteView
          target={
            draftId === null ? { kind: "server", threadRef: thread } : { kind: "draft", draftId }
          }
          background={modalOpen}
          panel={{ focused, visible }}
        />
      )}
    </ComposerHandleContext>
  );
}
