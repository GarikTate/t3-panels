import {
  RunId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
  type ScheduledTaskRunThread,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { makeThreadFixture } from "../test-fixtures";
import type { RunOwnershipView } from "./runOwnership";
import {
  liveRunRow,
  newestRunRows,
  scheduledTaskArchived,
  scheduledTaskListed,
  type RunRowFallback,
} from "./scheduledSection.logic";

const fetched = RunId.make("run-fetched");
const later = RunId.make("run-later");
const visited = "2026-11-13T21:00:00.000Z";

/** A chat whose latest run finished before its last visit, so it has no unread dot. */
function shellWith(runId: RunId | null) {
  return makeThreadFixture({
    lastVisitedAt: visited,
    latestRun:
      runId === null
        ? null
        : {
            runId,
            status: "completed",
            requestedAt: "2026-11-13T20:00:00.000Z",
            startedAt: "2026-11-13T20:00:00.000Z",
            completedAt: "2026-11-13T20:05:00.000Z",
            assistantMessageId: null,
          },
  });
}

const fallback = (runId: RunId | null, status: RunRowFallback["status"]): RunRowFallback => ({
  runId,
  status,
  unread: true,
});

it.each([
  {
    row: "no shell: the fetch-time status and dot",
    fallback: fallback(fetched, "failed"),
    shell: null,
    expected: { status: "failed", unread: true },
  },
  {
    row: "a shell with no run: the fetch-time status, the live dot",
    fallback: fallback(fetched, "running"),
    shell: shellWith(null),
    expected: { status: "running", unread: false },
  },
  {
    row: "a bound chat's row (no fetch-time run id): the live status",
    fallback: fallback(null, "failed"),
    shell: shellWith(later),
    expected: { status: "succeeded", unread: false },
  },
  {
    row: "the shell shows the row's run: the live status",
    fallback: fallback(fetched, "running"),
    shell: shellWith(fetched),
    expected: { status: "succeeded", unread: false },
  },
  {
    row: "a later run, finished fallback: the fallback holds",
    fallback: fallback(fetched, "failed"),
    shell: shellWith(later),
    expected: { status: "failed", unread: false },
  },
  {
    row: "a later run, running fallback: no status, since it is stale",
    fallback: fallback(fetched, "running"),
    shell: shellWith(later),
    expected: { status: null, unread: false },
  },
])("liveRunRow, $row", ({ fallback, shell, expected }) => {
  expect(liveRunRow(fallback, shell, undefined)).toEqual(expected);
});

const task = (patch: Partial<ScheduledTask> = {}) =>
  ({
    id: ScheduledTaskId.make("task-n8n"),
    enabled: true,
    threadId: null,
    threadMode: "new_thread",
    schedule: { type: "interval", everyMs: 60_000 },
    lastRunAt: null,
    nextRunAt: null,
    ...patch,
  }) as ScheduledTask;

const viewWith = (unarchived: number) =>
  ({ runCount: () => ({ total: unarchived + 1, unarchived }) }) as unknown as RunOwnershipView;

it.each([
  { row: "a new-session task with no runs", task: task(), unarchived: 0, listed: true },
  {
    row: "a same-session task with no unarchived run",
    task: task({ threadMode: "continue" }),
    unarchived: 0,
    listed: false,
  },
  {
    row: "a same-session task that owns an unarchived run (G11)",
    task: task({ threadMode: "continue" }),
    unarchived: 1,
    listed: true,
  },
])("scheduledTaskListed, $row", ({ task, unarchived, listed }) => {
  expect(scheduledTaskListed(task, viewWith(unarchived))).toBe(listed);
});

const once = { type: "once", runAt: "2026-11-16T10:00:00.000+00:00" } as const;
it.each([
  { row: "an active task", task: task(), archived: false },
  { row: "a paused task", task: task({ enabled: false }), archived: true },
  {
    row: "a one-off not yet run",
    task: task({ schedule: once, nextRunAt: "2026-11-16T10:00:00.000Z" }),
    archived: false,
  },
  {
    row: "a finished one-off",
    task: task({ schedule: once, lastRunAt: "2026-11-16T10:00:00.000Z" }),
    archived: true,
  },
])("scheduledTaskArchived, $row", ({ task, archived }) => {
  expect(scheduledTaskArchived(task)).toBe(archived);
});

const historyRow = (id: string, lastRunAt: string): ScheduledTaskRunThread => ({
  threadId: ThreadId.make(id),
  title: `Thread ${id}`,
  createdAt: lastRunAt,
  lastRunAt,
  runId: RunId.make(`${id}-run`),
  status: "succeeded",
  unread: false,
  archived: false,
});
const runShell = (id: string, requestedAt: string) =>
  makeThreadFixture({
    id: ThreadId.make(id),
    title: `Live ${id}`,
    latestRun: {
      runId: RunId.make(`${id}-live`),
      status: "running",
      requestedAt,
      startedAt: requestedAt,
      completedAt: null,
      assistantMessageId: null,
    },
  });

it("newestRunRows ranks a live run History has not listed yet first, ties by thread id, five at most", () => {
  const history = ["r5", "r4", "r3", "r2", "r1"].map((id, index) =>
    historyRow(id, `2026-11-1${5 - index}T10:00:00.000Z`),
  );
  const rows = newestRunRows(history, [
    runShell("r6", "2026-11-16T10:00:00.000Z"),
    // Its live rank moved it up to tie with r5; the higher id wins the tie.
    runShell("r9", "2026-11-15T10:00:00.000Z"),
  ]);
  expect(rows.map((row) => row.threadId)).toEqual(["r6", "r9", "r5", "r4", "r3"]);
  expect(rows[0]).toEqual({
    threadId: "r6",
    title: "Live r6",
    fallback: { runId: "r6-live", status: null, unread: false },
  });
  expect(rows[2]!.fallback).toEqual({ runId: "r5-run", status: "succeeded", unread: false });
  expect(newestRunRows(null, [runShell("r6", "2026-11-16T10:00:00.000Z")])).toHaveLength(1);
  // An older run waiting on an approval stays after the newest five (D7).
  const waiting = { ...runShell("r0", "2026-11-01T10:00:00.000Z"), hasPendingApprovals: true };
  const withWaiting = newestRunRows(history, [runShell("r6", "2026-11-16T10:00:00.000Z"), waiting]);
  expect(withWaiting.map((row) => row.threadId)).toEqual(["r6", "r5", "r4", "r3", "r2", "r0"]);
});
