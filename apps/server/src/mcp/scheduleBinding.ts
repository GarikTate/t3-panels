import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ScheduledTaskThreadMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

export interface ScheduleBindingInput {
  readonly requestedMode: "new_thread" | "continue" | undefined;
  readonly destinationThreadId: ThreadId | undefined;
  readonly bindToCurrentThread: boolean | undefined;
  readonly freshSession: boolean | undefined;
  readonly existing: {
    readonly threadMode: ScheduledTaskThreadMode;
    readonly threadId: ThreadId | null;
    readonly projectId: ProjectId;
  } | null;
  readonly callerThread: { readonly id: ThreadId; readonly projectId: ProjectId } | undefined;
  readonly projectId: ProjectId;
}

const refuse = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** The field that contradicts an explicit `threadMode`, if any. */
function threadModeConflict(input: ScheduleBindingInput): string | undefined {
  const { requestedMode, destinationThreadId, bindToCurrentThread, freshSession } = input;
  if (requestedMode === undefined) return undefined;
  if (freshSession === true) return "freshSession: true";
  if (requestedMode === "new_thread" && destinationThreadId !== undefined) {
    return "destinationThreadId";
  }
  if (bindToCurrentThread === (requestedMode === "new_thread")) {
    return `bindToCurrentThread: ${bindToCurrentThread}`;
  }
  return undefined;
}

/**
 * Which chat a scheduled task posts into: `threadMode` first, else the older
 * aliases. `loadDestination` fails for a chat that does not exist.
 */
export const resolveScheduleBinding = Effect.fn("OrchestratorMcpService.resolveScheduleBinding")(
  function* (
    input: ScheduleBindingInput,
    loadDestination: (
      threadId: ThreadId,
    ) => Effect.Effect<
      Pick<OrchestrationV2ThreadShell, "projectId" | "archivedAt">,
      OrchestratorMcpFailure
    >,
  ) {
    const { requestedMode, destinationThreadId, bindToCurrentThread, freshSession } = input;
    const { existing, callerThread, projectId } = input;
    const modeConflict = threadModeConflict(input);
    if (modeConflict !== undefined) {
      return yield* refuse(`threadMode "${requestedMode}" conflicts with ${modeConflict}.`);
    }
    if (
      destinationThreadId !== undefined &&
      bindToCurrentThread !== undefined &&
      !(bindToCurrentThread && destinationThreadId === callerThread?.id)
    ) {
      return yield* refuse(
        bindToCurrentThread
          ? "bindToCurrentThread: true names this chat, a different chat from destinationThreadId. Pass only destinationThreadId."
          : "bindToCurrentThread: false conflicts with destinationThreadId.",
      );
    }
    if (
      bindToCurrentThread === true &&
      (callerThread === undefined || callerThread.projectId !== projectId)
    ) {
      return yield* refuse(
        callerThread === undefined
          ? "bindToCurrentThread needs an agent running inside a T3 thread."
          : "bindToCurrentThread binds to this thread, which belongs to a different project.",
      );
    }

    let threadMode: ScheduledTaskThreadMode;
    let threadId: ThreadId | null;
    if (requestedMode === "new_thread") {
      threadMode = "new_thread";
      threadId = null;
    } else if (requestedMode === "continue") {
      threadMode = "continue";
      // A task that already keeps one chat stays where it is; only a destination moves it.
      if (destinationThreadId !== undefined) threadId = destinationThreadId;
      else if (existing !== null && existing.threadMode !== "new_thread") {
        threadId = existing.threadId;
      } else if (callerThread !== undefined && callerThread.projectId !== projectId) {
        return yield* refuse(
          `This chat belongs to a different project. Pass a destinationThreadId in project ${projectId}.`,
        );
      } else threadId = callerThread?.id ?? null;
    } else {
      // The aliases, as before: a destination binds like bindToCurrentThread naming that chat.
      const bind = destinationThreadId !== undefined ? true : bindToCurrentThread;
      const bindTarget = destinationThreadId ?? callerThread?.id ?? null;
      if (existing === null) {
        const bound = bind ?? (callerThread !== undefined && callerThread.projectId === projectId);
        threadId = bound ? bindTarget : null;
        threadMode = freshSession ? "fresh_session" : bound ? "continue" : "new_thread";
      } else {
        threadId = bind === undefined ? existing.threadId : bind ? bindTarget : null;
        threadMode =
          freshSession === undefined && bind === undefined
            ? existing.threadMode
            : (freshSession ?? (bind !== false && existing.threadMode === "fresh_session"))
              ? "fresh_session"
              : threadId === null && (bind === false || existing.threadMode === "new_thread")
                ? "new_thread"
                : "continue";
      }
    }

    if (
      existing !== null &&
      existing.projectId !== projectId &&
      threadId !== null &&
      threadId === existing.threadId
    ) {
      return yield* refuse(
        `This task posts into a chat in project ${existing.projectId}. To move it to project ${projectId}, pass threadMode: "new_thread" or a destinationThreadId in that project.`,
      );
    }
    // An unchanged destination is not rechecked, so a task on an archived chat stays editable.
    if (
      destinationThreadId !== undefined &&
      !(destinationThreadId === existing?.threadId && projectId === existing.projectId)
    ) {
      const destination = yield* loadDestination(destinationThreadId);
      if (destination.archivedAt !== null) {
        return yield* refuse(
          `Chat ${destinationThreadId} is archived. Unarchive it or pick another destinationThreadId.`,
        );
      }
      if (destination.projectId !== projectId) {
        return yield* refuse(
          `Chat ${destinationThreadId} belongs to a different project than the task (${projectId}).`,
        );
      }
    }
    return {
      threadMode,
      threadId,
      clearThread: existing !== null && existing.threadId !== null && threadId === null,
    };
  },
);
