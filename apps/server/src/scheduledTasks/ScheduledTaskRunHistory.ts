import {
  RunId,
  SCHEDULED_TASK_RUN_THREADS_LIMIT,
  ScheduledTaskError,
  type ScheduledTaskListRunThreadsInput,
  type ScheduledTaskListRunThreadsResult,
  type ScheduledTaskRunThread,
  type ScheduledTaskRunThreadStatus,
  type ScheduledTaskRunThreadsCursor,
  ThreadId,
  scheduledRunThreadStatus,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { type OwnedRunRow, readOwnedRuns, shellRunIdSql } from "./scheduledRunOwnershipSql.ts";

interface RunThreadRow {
  readonly thread_id: string;
  readonly title: string;
  readonly thread_created_at: string;
  readonly archived: number;
  readonly last_run_at: string;
  readonly run_id: string | null;
  readonly run_status: string | null;
  readonly completed_at: string | null;
  readonly last_visited_at: string | null;
  readonly launch_command_id: string | null;
}

interface TaskRunStateRow {
  readonly thread_id: string | null;
  readonly last_run_status: string;
  readonly last_run_at: string | null;
  readonly last_run_webhook_delivery_id: string | null;
}

// Mirrors hasUnseenCompletion / hasUnseenFailure in apps/web/src/components/Sidebar.logic.ts.
function isUnread(row: RunThreadRow): boolean {
  if (row.completed_at === null || row.run_status === null) return false;
  const completedAt = Date.parse(row.completed_at);
  if (row.run_status === "failed") {
    if (row.last_visited_at === null) return true;
    const visitedAt = Date.parse(row.last_visited_at);
    return Number.isNaN(completedAt) || Number.isNaN(visitedAt) || completedAt > visitedAt;
  }
  if (Number.isNaN(completedAt) || row.last_visited_at === null) return false;
  const visitedAt = Date.parse(row.last_visited_at);
  return Number.isNaN(visitedAt) || completedAt > visitedAt;
}

/**
 * A thread with no run never got its first message. It is still launching only while the task
 * runs that launch: the same start time (`markRunning` sets `last_run_at`) or webhook delivery.
 */
function runlessStatus(
  launchPrefix: string,
  commandId: string | null,
  task: TaskRunStateRow | undefined,
): ScheduledTaskRunThreadStatus {
  if (commandId === null || task?.last_run_status !== "running") return "failed";
  const launch = commandId.slice(launchPrefix.length);
  if (launch.startsWith("webhook:")) {
    return launch.slice("webhook:".length) === task.last_run_webhook_delivery_id
      ? "running"
      : "failed";
  }
  const startedAt = Number(launch.slice(0, launch.indexOf(":")));
  return task.last_run_at !== null && Date.parse(task.last_run_at) === startedAt
    ? "running"
    : "failed";
}

const threadIdsJson = (threadIds: ReadonlyArray<ThreadId>): string => JSON.stringify(threadIds);

// Code-unit order, as SQLite's BINARY collation sorts the sidebar's positions.
const newestFirst = (left: OwnedRunRow, right: OwnedRunRow): number =>
  left.rankAt !== right.rankAt
    ? left.rankAt < right.rankAt
      ? 1
      : -1
    : left.threadId === right.threadId
      ? 0
      : left.threadId < right.threadId
        ? 1
        : -1;

const isOlderThan = (row: OwnedRunRow, cursor: ScheduledTaskRunThreadsCursor): boolean =>
  row.rankAt < cursor.lastRunAt ||
  (row.rankAt === cursor.lastRunAt && row.threadId < cursor.threadId);

const readPage = Effect.fn("ScheduledTaskRunHistory.readPage")(function* (
  input: ScheduledTaskListRunThreadsInput,
) {
  const sql = yield* SqlClient.SqlClient;
  const limit = input.limit ?? SCHEDULED_TASK_RUN_THREADS_LIMIT;
  const [task] = yield* sql<TaskRunStateRow>`
    SELECT thread_id, last_run_status, last_run_at, last_run_webhook_delivery_id
    FROM scheduled_tasks WHERE task_id = ${input.id}
  `;
  const owned = (yield* readOwnedRuns({ forTask: input.id }))
    .filter(
      (row) =>
        !(input.unarchivedOnly === true && row.archived) &&
        (input.cursor === undefined || isOlderThan(row, input.cursor)),
    )
    .toSorted(newestFirst);
  const page = owned.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    owned.length > limit && last !== undefined
      ? { lastRunAt: last.rankAt, threadId: last.threadId }
      : null;
  // The bound chat is no run of the task, so it leads page 1 and the cursor never reaches it.
  const bound =
    input.cursor === undefined && input.unarchivedOnly !== true ? (task?.thread_id ?? null) : null;
  const threadIds = [
    ...(bound === null ? [] : [ThreadId.make(bound)]),
    ...page.map((row) => row.threadId),
  ];

  const launchPrefix = `scheduled-task:${input.id}:`;
  const launchPrefixEnd = `${launchPrefix.slice(0, -1)};`;
  const rows = yield* sql<RunThreadRow>`
    SELECT t.thread_id AS thread_id, t.title AS title, t.created_at AS thread_created_at,
      t.archived_at IS NOT NULL AS archived, coalesce(r.requested_at, t.created_at) AS last_run_at,
      r.run_id AS run_id, r.status AS run_status, r.completed_at AS completed_at,
      json_extract(t.payload_json, '$.lastVisitedAt') AS last_visited_at,
      (
        SELECT c.command_id FROM orchestration_command_receipts c
        WHERE c.aggregate_kind = 'thread' AND c.aggregate_id = t.thread_id
          AND c.command_type = 'thread.create' AND c.status = 'accepted'
          AND c.command_id >= ${launchPrefix} AND c.command_id < ${launchPrefixEnd}
        LIMIT 1
      ) AS launch_command_id
    FROM orchestration_v2_projection_threads t
    LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = ${shellRunIdSql(sql)}
    WHERE t.thread_id IN (SELECT value FROM json_each(${threadIdsJson(threadIds)}))
      AND t.deleted_at IS NULL
  `;
  const byId = new Map(rows.map((row) => [row.thread_id, row]));
  const rankAt = new Map(page.map((row) => [row.threadId, row.rankAt]));
  const threads = threadIds.flatMap((threadId): ReadonlyArray<ScheduledTaskRunThread> => {
    const row = byId.get(threadId);
    if (row === undefined) return [];
    return [
      {
        threadId,
        title: row.title,
        createdAt: row.thread_created_at,
        lastRunAt: rankAt.get(threadId) ?? row.last_run_at,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        status:
          row.run_id === null
            ? runlessStatus(launchPrefix, row.launch_command_id, task)
            : scheduledRunThreadStatus(row.run_status),
        unread: isUnread(row),
        archived: row.archived === 1,
      },
    ];
  });
  return { threads, truncated: nextCursor !== null, nextCursor };
});

/** A task's runs (design 5.5), newest first, after its current bound chat on the first page. */
export const listScheduledTaskRunThreads: (
  input: ScheduledTaskListRunThreadsInput,
) => Effect.Effect<ScheduledTaskListRunThreadsResult, ScheduledTaskError, SqlClient.SqlClient> =
  Effect.fn("ScheduledTaskRunHistory.listRunThreads")(function* (input) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(readPage(input)).pipe(
      NodeSqliteClient.readOnly,
      Effect.tapError((cause) =>
        Effect.logError("Could not list a scheduled task's runs", { taskId: input.id, cause }),
      ),
      Effect.mapError(
        (cause) =>
          new ScheduledTaskError({
            message: "Could not list this task's runs.",
            taskId: input.id,
            cause,
          }),
      ),
    );
  });
