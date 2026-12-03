import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { hasUnseenRunFailure } from "@t3tools/client-runtime/state/thread-settled";
import {
  scheduledRunThreadStatus,
  scheduledTaskThreadMode,
  type EnvironmentId,
  type RunId,
  type ScheduledTask,
  type ScheduledTaskRunThread,
  type ScheduledTaskRunThreadStatus,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import type * as React from "react";

import {
  hasUnseenCompletion,
  resolveSidebarThreadStatus,
  resolveThreadLastVisitedAt,
} from "../components/Sidebar.logic";
import { scheduleLabel } from "../components/settings/scheduledTasksSettings.logic";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { openSessionFromClick, sessionPanelsOn } from "../sessionPanels/openSession";
import type { RunOwnershipView } from "./runOwnership";
import { NEWEST_KEPT, runRank } from "./scheduledVisibility";

export const SCHEDULED_SECTION_EXPANDED_KEY = "archy-t3:sidebar:scheduled-expanded";
/** Keys (`environmentId:taskId`) of the tasks folded open in the sidebar. */
export const SCHEDULED_TASK_OPEN_KEY = "archy-t3:sidebar:scheduled-task-open";

export function scheduledTaskSummary(
  task: ScheduledTask,
  timestampFormat: TimestampFormat,
): string {
  if (task.blockedByPolicy) return task.blockedByPolicy;
  if (!task.enabled) return "Paused";
  if (scheduledTaskArchived(task)) return "Finished";
  return scheduleLabel(task.schedule, timestampFormat);
}

/** Listed in the sidebar: a new-session task, or one that still owns an unarchived run (G11). */
export function scheduledTaskListed(task: ScheduledTask, view: RunOwnershipView): boolean {
  return scheduledTaskThreadMode(task) === "new_thread" || view.runCount(task.id).unarchived > 0;
}

/** Under Archived: paused, or a one-off that has run and will not run again. */
export function scheduledTaskArchived(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt" | "nextRunAt">,
): boolean {
  return (
    !task.enabled ||
    (task.schedule.type === "once" && task.lastRunAt !== null && task.nextRunAt === null)
  );
}

export function scheduledTaskPath(environmentId: EnvironmentId, taskId: string) {
  return {
    to: "/scheduled/$environmentId/$taskId",
    params: { environmentId, taskId },
  } as const;
}

const RUN_STATUS_LABELS = {
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
} as const satisfies Record<ScheduledTaskRunThreadStatus, string>;

export function runStatusLabel(status: ScheduledTaskRunThreadStatus) {
  return RUN_STATUS_LABELS[status];
}

export type RunRowFallback = {
  readonly runId: RunId | null;
  readonly status: ScheduledTaskRunThreadStatus | null;
  readonly unread: boolean;
};

/**
 * A history row's status and unread dot: the live shell where it shows the row's run, else the
 * fetch-time fallback. The shell never hides a row: `thread.removed` covers archiving too.
 */
export function liveRunRow(
  fallback: RunRowFallback,
  shell: EnvironmentThreadShell | null,
  localLastVisitedAt: string | undefined,
): { status: ScheduledTaskRunThreadStatus | null; unread: boolean } {
  if (shell === null) return { status: fallback.status, unread: fallback.unread };
  const input = {
    ...shell,
    lastVisitedAt: resolveThreadLastVisitedAt(shell.lastVisitedAt, localLastVisitedAt),
  };
  const unread = hasUnseenCompletion(input) || hasUnseenRunFailure(input);
  const latest = shell.latestRun;
  if (latest === null) return { status: fallback.status, unread };
  if (fallback.runId === null || latest.runId === fallback.runId) {
    return { status: scheduledRunThreadStatus(latest.status), unread };
  }
  // The chat moved on to a later run: a finished fallback still holds, a "running" one is stale.
  return { status: fallback.status === "running" ? null : fallback.status, unread };
}

/** Opens a run row like a main chat row; true means the caller prevents navigation (Ctrl is ignored). */
export function openRunThread(ref: ScopedThreadRef, event: React.MouseEvent): boolean {
  if (!sessionPanelsOn()) return false;
  if (event.ctrlKey || event.metaKey) return true;
  return openSessionFromClick(ref, event);
}

/** A run waiting on an approval or an answer: it never notifies, so the sidebar shows it red (D7). */
export function runWaitsOnYou(shell: EnvironmentThreadShell): boolean {
  const status = resolveSidebarThreadStatus(shell);
  return status === "approval" || status === "input";
}

export type SidebarRunEntry = {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly fallback: RunRowFallback;
};

/**
 * A task's newest unarchived runs: its History page plus loaded runs the page predates, ranked
 * like the server (a loaded run by its live rank), newest first, ties by thread id descending.
 * An older loaded run that waits on you stays too, so its red row is reachable.
 */
export function newestRunRows(
  history: ReadonlyArray<ScheduledTaskRunThread> | null,
  shells: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<SidebarRunEntry> {
  const live = new Map(shells.map((shell) => [shell.id, shell] as const));
  const rows = new Map<ThreadId, { entry: SidebarRunEntry; rank: string; waits: boolean }>();
  for (const row of history ?? []) {
    const shell = live.get(row.threadId);
    rows.set(row.threadId, {
      entry: {
        threadId: row.threadId,
        title: row.title,
        fallback: { runId: row.runId, status: row.status, unread: row.unread },
      },
      rank: shell === undefined ? row.lastRunAt : runRank(shell),
      waits: shell !== undefined && runWaitsOnYou(shell),
    });
  }
  for (const shell of shells) {
    if (rows.has(shell.id)) continue;
    rows.set(shell.id, {
      entry: {
        threadId: shell.id,
        title: shell.title,
        fallback: { runId: shell.latestRun?.runId ?? null, status: null, unread: false },
      },
      rank: runRank(shell),
      waits: runWaitsOnYou(shell),
    });
  }
  return [...rows.values()]
    .sort(
      (a, b) =>
        Date.parse(b.rank) - Date.parse(a.rank) || b.entry.threadId.localeCompare(a.entry.threadId),
    )
    .filter((row, index) => index < NEWEST_KEPT || row.waits)
    .map((row) => row.entry);
}
