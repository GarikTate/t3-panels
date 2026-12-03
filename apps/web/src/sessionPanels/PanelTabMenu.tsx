import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { useRef, type KeyboardEvent, type MouseEvent } from "react";

import { resolveRenameCommit } from "../components/chat/ChatHeader";
import { canShareWithGuestAtom } from "../components/chat/guestShareAvailability";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import { useProject, useQuietThreadShell } from "../state/entities";
import { readEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";

/** The tab's right-click handler: the thread menu for a server thread, the default menu for a draft. */
export function usePanelTabMenu(
  threadRef: ScopedThreadRef,
  onStartRename: () => void,
): (event: MouseEvent) => void {
  const isDraft = useComposerDraftStore((store) => store.getDraftIdByRef(threadRef) !== null);
  const thread = useQuietThreadShell(threadRef);
  const project = useProject(
    thread ? scopeProjectRef(threadRef.environmentId, thread.projectId) : null,
  );
  const canShareWithGuest = useAtomValue(canShareWithGuestAtom(threadRef.environmentId));
  const { openMenu } = useThreadActionMenu({
    threadRef,
    projectCwd: project?.workspaceRoot ?? null,
    onStartRename,
    canShareWithGuest,
  });
  return (event) => {
    if (isDraft) return;
    event.preventDefault();
    openMenu({ x: event.clientX, y: event.clientY });
  };
}

export function PanelTabRenameField({
  threadRef,
  title,
  onDone,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly title: string;
  readonly onDone: () => void;
}) {
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const doneRef = useRef(false);
  const finish = (value: string | null) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone();
    if (value === null) return;
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    const resolution = resolveRenameCommit({ title: value, originalTitle: title });
    if (resolution.action === "reject-empty") {
      toastManager.add({ type: "warning", title: "Thread title cannot be empty" });
      return;
    }
    if (resolution.action === "noop") return;
    void updateThreadMetadata({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, title: resolution.title },
    }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to rename thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
      }
    });
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") finish(event.currentTarget.value);
    else if (event.key === "Escape") finish(null);
  };
  return (
    <input
      autoFocus
      dir="auto"
      aria-label="Thread title"
      className="w-48 min-w-0 rounded bg-transparent px-2 py-1 outline-none ring-1 ring-inset ring-ring/50 focus:ring-ring"
      defaultValue={title}
      onBlur={(event) => finish(event.currentTarget.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
    />
  );
}
