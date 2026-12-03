import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type ScopedThreadRef,
  type ThreadId,
  scheduledFeatureOn,
} from "@t3tools/contracts";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope } from "../state/session";
import { runOwnershipFor, type RunOwnershipView } from "./runOwnership";

export type RunChatListMenuId = "scheduled-run:to-chat-list" | "scheduled-run:to-scheduled";

/** The one Move item for an owned, unarchived run; nothing for any other thread. */
export function runChatListMenuItemsFor(state: {
  featureOn: boolean;
  view: RunOwnershipView;
  threadId: ThreadId;
  canOperate: boolean;
}): ReadonlyArray<ContextMenuItem<RunChatListMenuId>> {
  const owner = state.view.ownerOf(state.threadId);
  if (!state.featureOn || !state.view.chatListSupported || owner == null || owner.archived) {
    return [];
  }
  const item: ContextMenuItem<RunChatListMenuId> = state.view.chatList.has(state.threadId)
    ? { id: "scheduled-run:to-scheduled", label: "Move back to Scheduled" }
    : { id: "scheduled-run:to-chat-list", label: "Move to chat list" };
  return [state.canOperate ? item : { ...item, disabled: true }];
}

export function runChatListMenuItems(
  threadRef: ScopedThreadRef,
): ReadonlyArray<ContextMenuItem<RunChatListMenuId>> {
  const { environmentId } = threadRef;
  const featureOn = scheduledFeatureOn(
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)),
  );
  if (!featureOn) return [];
  return runChatListMenuItemsFor({
    featureOn,
    view: runOwnershipFor(environmentId).view(),
    threadId: threadRef.threadId,
    canOperate: readEnvironmentScope(environmentId, AuthOrchestrationOperateScope),
  });
}

export function isRunChatListMenuId(id: string): id is RunChatListMenuId {
  return id === "scheduled-run:to-chat-list" || id === "scheduled-run:to-scheduled";
}

export async function setRunInChatList(
  threadRef: ScopedThreadRef,
  inChatList: boolean,
): Promise<void> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.setScheduledRunChatList,
    { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId, inChatList } },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    console.error("Could not move the run", error);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not move the run",
        description: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  runOwnershipFor(threadRef.environmentId).pull();
}

export function applyRunChatListMenuAction(
  threadRef: ScopedThreadRef,
  id: RunChatListMenuId,
): Promise<void> {
  return setRunInChatList(threadRef, id === "scheduled-run:to-chat-list");
}
