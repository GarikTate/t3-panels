import type { ScheduledTaskThreadMode } from "@t3tools/contracts";

import type { DraftState } from "../components/settings/scheduledTasksSettings.logic";
import type { ScheduledTaskEditorSeam, ScheduledTaskThreadModeChoice } from "./editorSeam";

export const SCHEDULED_THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string> = {
  new_thread: "New session each run",
  continue: "Same session (keeps memory)",
  fresh_session: "Same chat, fresh session (old)",
};

/** The old fresh-session mode stays selectable only for a task that already uses it. */
export function forkThreadModes(
  current: ScheduledTaskThreadMode | null,
): ReadonlyArray<ScheduledTaskThreadModeChoice> {
  const modes: ScheduledTaskThreadMode[] =
    current === "fresh_session"
      ? ["new_thread", "continue", "fresh_session"]
      : ["new_thread", "continue"];
  return modes.map((mode) => ({ mode, label: SCHEDULED_THREAD_MODE_LABELS[mode] }));
}

const FORK_NEW_TASK_DEFAULTS: Partial<DraftState> = { workspaceMode: "root" };

/** Leaves the thread but, unlike stock, keeps the workspace (the project checkout stays). */
export function keepWorkspaceUnbind(draft: DraftState): DraftState {
  if (!draft.threadId) return draft;
  return { ...draft, threadId: "" };
}

export function keepWorkspaceChangeProject(draft: DraftState, projectId: string): DraftState {
  if (projectId === draft.projectId) return draft;
  return { ...keepWorkspaceUnbind(draft), projectId };
}

export function forkEditorSeam(input: {
  readonly current: ScheduledTaskThreadMode | null;
  readonly presentation: "dialog" | "inline";
}): ScheduledTaskEditorSeam {
  return {
    presentation: input.presentation,
    threadModes: forkThreadModes(input.current),
    newTaskDefaults: FORK_NEW_TASK_DEFAULTS,
    unbindDraft: keepWorkspaceUnbind,
    changeProject: keepWorkspaceChangeProject,
  };
}
