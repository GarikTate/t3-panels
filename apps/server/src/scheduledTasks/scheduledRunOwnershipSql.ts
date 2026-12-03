import { ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/** Each task keeps this many of its newest unarchived runs in the thread shell. */
export const SCHEDULED_RUN_NEWEST_KEPT = 5;

/**
 * The kept table (every chat that was ever a task's bound chat, so it stays a normal chat after
 * an unbind) and the chat-list table (the last manual move of a run in or out of the chat list).
 */
export const ensureKeptThreadsTable = Effect.fn("ScheduledRunOwnership.ensureKeptThreadsTable")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    // Not a numbered migration: a fork id would collide with a future upstream one.
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_kept_threads (
        thread_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        kept_at TEXT NOT NULL
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS scheduled_task_chat_list (
        thread_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('in', 'out')),
        set_at TEXT NOT NULL
      )
    `;
    const keptAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT OR IGNORE INTO scheduled_task_kept_threads (thread_id, task_id, kept_at)
      SELECT thread_id, task_id, ${keptAt} FROM scheduled_tasks WHERE thread_id IS NOT NULL
    `;
  },
);

export const recordKeptThread = Effect.fn("ScheduledRunOwnership.recordKeptThread")(function* (
  threadId: ThreadId,
  taskId: ScheduledTaskId,
) {
  const sql = yield* SqlClient.SqlClient;
  const keptAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT OR IGNORE INTO scheduled_task_kept_threads (thread_id, task_id, kept_at)
    VALUES (${threadId}, ${taskId}, ${keptAt})
  `;
});

export const writeChatListState = Effect.fn("ScheduledRunOwnership.writeChatListState")(function* (
  threadId: ThreadId,
  taskId: ScheduledTaskId,
  state: "in" | "out",
  setAt: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO scheduled_task_chat_list (thread_id, task_id, state, set_at)
    VALUES (${threadId}, ${taskId}, ${state}, ${setAt})
    ON CONFLICT (thread_id) DO UPDATE SET
      task_id = excluded.task_id, state = excluded.state, set_at = excluded.set_at
  `;
});

/**
 * Whether run `threadId` is in the chat list: moved in by hand, or a genuine user reply came
 * after its last Move back (scheduler prompts, notifications and delegated results don't count).
 */
const inChatListSql = (sql: SqlClient.SqlClient, threadId: Statement.Fragment) => sql`(
  EXISTS (
    SELECT 1 FROM scheduled_task_chat_list c WHERE c.thread_id = ${threadId} AND c.state = 'in'
  )
  OR EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages reply
    WHERE reply.thread_id = ${threadId} AND reply.role = 'user'
      AND json_extract(reply.payload_json, '$.createdBy') = 'user'
      AND json_extract(reply.payload_json, '$.notification') IS NULL
      AND json_extract(reply.payload_json, '$.delegatedCompletion') IS NULL
      AND NOT (reply.message_id >= 'scheduled-task-message:'
        AND reply.message_id < 'scheduled-task-message;')
      AND reply.created_at > coalesce((
        SELECT c.set_at FROM scheduled_task_chat_list c
        WHERE c.thread_id = ${threadId} AND c.state = 'out'
      ), '')
  )
)`;

const SCHEDULER_COMMAND_PREFIX = "scheduled-task:";

/**
 * The accepted thread.create receipts of scheduler launches, each with its owner: the longest
 * existing task id T for which the command id is `scheduled-task:T:<digits>:(scheduled|manual)`
 * or `scheduled-task:T:webhook:<id>` (ScheduledTaskService runTask's fireKey).
 */
const launchReceipts = (
  sql: SqlClient.SqlClient,
  options: {
    readonly forTask?: ScheduledTaskId | undefined;
    readonly threadIds?: ReadonlyArray<ThreadId> | undefined;
    readonly sinceSequence?: number | undefined;
  },
) => {
  // A named task's launches all start with its own prefix; owners still compete over every task.
  const prefix =
    options.forTask === undefined
      ? SCHEDULER_COMMAND_PREFIX
      : `${SCHEDULER_COMMAND_PREFIX}${options.forTask}:`;
  // The next byte after ":" is ";", so this range is exactly the ids that start with the prefix.
  const prefixEnd = `${prefix.slice(0, -1)};`;
  // Positions 16 and 17 sit right after "scheduled-task:" and after "<task id>:".
  const suffix = sql.literal("substr(r.command_id, 17 + length(s.task_id))");
  return sql`
    tasks AS (
      SELECT task_id FROM scheduled_tasks${
        options.forTask === undefined ? sql`` : sql` UNION SELECT ${options.forTask}`
      }
    ),
    receipts AS (
      SELECT r.aggregate_id AS thread_id, r.result_sequence, s.task_id,
        row_number() OVER (PARTITION BY r.command_id ORDER BY length(s.task_id) DESC) AS owner_pick
      -- Without the hint SQLite builds an automatic index over every receipt on each read.
      FROM orchestration_command_receipts r
        INDEXED BY sqlite_autoindex_orchestration_command_receipts_1
      JOIN tasks s
        ON substr(r.command_id, 16, length(s.task_id) + 1) = s.task_id || ':'
      WHERE r.command_id >= ${prefix} AND r.command_id < ${prefixEnd}
        AND r.command_type = 'thread.create' AND r.status = 'accepted'
        AND (
          (instr(${suffix}, ':') > 1
            AND substr(${suffix}, 1, instr(${suffix}, ':') - 1) NOT GLOB '*[^0-9]*'
            AND substr(${suffix}, instr(${suffix}, ':') + 1) IN ('scheduled', 'manual'))
          OR ${suffix} GLOB 'webhook:?*'
        )${
          options.sinceSequence === undefined
            ? sql``
            : sql` AND r.result_sequence > ${options.sinceSequence}`
        }${
          options.threadIds === undefined
            ? sql``
            : sql` AND r.aggregate_id IN (SELECT value FROM json_each(${JSON.stringify(options.threadIds)}))`
        }
    )
  `;
};

/** Owned launches: the owner exists and the thread is no task's bound chat, kept or deleted. */
const ownedLaunches = (sql: SqlClient.SqlClient) => sql`
  FROM receipts x
  -- Drive from the scheduler's receipts into threads, never the other way round.
  CROSS JOIN orchestration_v2_projection_threads t
    ON t.thread_id = x.thread_id AND t.deleted_at IS NULL
  WHERE x.owner_pick = 1
    AND x.thread_id NOT IN (SELECT thread_id FROM scheduled_task_kept_threads)
    AND x.thread_id NOT IN (SELECT thread_id FROM scheduled_tasks WHERE thread_id IS NOT NULL)
`;

/** For `NOT IN`: every owned run's thread id, except runs in the chat list. */
export const ownedRunThreadIdsSql = (sql: SqlClient.SqlClient): Statement.Fragment => sql`(
  WITH ${launchReceipts(sql, {})}
  SELECT x.thread_id ${ownedLaunches(sql)}
    AND NOT ${inChatListSql(sql, sql.literal("x.thread_id"))}
)`;

/** Every owned run in the chat list, archived or not. */
export const readChatListRuns = Effect.fn("ScheduledRunOwnership.readChatListRuns")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly thread_id: string }>`
    WITH ${launchReceipts(sql, {})}
    SELECT x.thread_id ${ownedLaunches(sql)}
      AND ${inChatListSql(sql, sql.literal("x.thread_id"))}
    ORDER BY x.thread_id
  `;
  return rows.map((row) => ThreadId.make(row.thread_id));
});

// Mirrors ProjectionStore's isSilentShellRun (isSilentRunForShell): T3 Code's own idle compaction.
const isSilentRun = (sql: SqlClient.SqlClient, alias: string) => {
  const run = sql.literal(alias);
  return sql`(
    ${run}.status <> 'failed'
    AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_messages prompt
      WHERE prompt.message_id = json_extract(${run}.payload_json, '$.userMessageId')
        AND prompt.role = 'user'
        AND lower(trim(json_extract(prompt.payload_json, '$.text'),
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
            8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
        )) = '/compact'
        AND coalesce(json_array_length(prompt.payload_json, '$.attachments'), 0) = 0
        AND (
          json_extract(prompt.payload_json, '$.idleCompaction') IS NOT NULL
          OR (
            json_extract(prompt.payload_json, '$.createdBy') = 'agent'
            AND json_extract(prompt.payload_json, '$.creationSource') = 'server'
          )
        )
    ) AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items compaction
      WHERE compaction.thread_id = ${run}.thread_id AND compaction.run_id = ${run}.run_id
        AND compaction.type = 'compaction'
        AND compaction.status = 'failed'
    )
  )`;
};

// Mirrors ProjectionStore's presentedShellRunId (latestUnheldRun): the newest run not held in
// the queue and not a silent compaction.
const presentedRunId = (sql: SqlClient.SqlClient) => sql`(
    SELECT candidate.run_id
    FROM orchestration_v2_projection_runs candidate
    WHERE candidate.thread_id = t.thread_id
      AND NOT (
        candidate.status = 'queued'
        AND json_extract(candidate.payload_json, '$.queueHeld') IS 1
      )
      AND NOT ${isSilentRun(sql, "candidate")}
    ORDER BY candidate.ordinal DESC, candidate.run_id DESC
    LIMIT 1
  )`;

const presentedRunRequestedAt = (sql: SqlClient.SqlClient) => sql`(
  SELECT p.requested_at FROM orchestration_v2_projection_runs p
  WHERE p.run_id = ${presentedRunId(sql)}
)`;

// Mirrors the shell snapshot's `blocked` swap (ProjectionStore selectShellThreadRows, which
// getThreadShell and client shells read): when the run that ended last failed on a usage limit,
// the shell presents it instead.
const usageLimitRun = (sql: SqlClient.SqlClient, column: "run_id" | "requested_at") => sql`(
  SELECT b.${sql.literal(column)} FROM orchestration_v2_projection_runs b
  WHERE b.run_id = (
    -- latestExecutedRun: the run that ended last (runRanAfter).
    SELECT candidate.run_id
    FROM orchestration_v2_projection_runs candidate
    WHERE candidate.thread_id = t.thread_id
      AND candidate.status <> 'queued'
      AND NOT (
        candidate.status = 'cancelled'
        AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
      )
    ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
      candidate.ordinal DESC, candidate.run_id DESC
    LIMIT 1
  )
    AND b.status = 'failed'
    -- threadErrorSummary: the latest root failure counts unless the session reports another error.
    AND (
      SELECT json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
        AND coalesce((
          SELECT json_extract(session.payload_json, '$.lastError')
          FROM orchestration_v2_projection_provider_session_bindings binding
          CROSS JOIN orchestration_v2_projection_provider_sessions session
            ON session.provider_session_id = binding.provider_session_id
          WHERE binding.thread_id = t.thread_id
            AND session.provider_instance_id = t.provider_instance_id
          ORDER BY session.updated_at DESC, session.provider_session_id DESC
          LIMIT 1
        ), json_extract(item.payload_json, '$.failure.message'))
          IS json_extract(item.payload_json, '$.failure.message')
      FROM orchestration_v2_projection_turn_items item
      WHERE item.thread_id = t.thread_id
        AND item.run_id = b.run_id
        AND item.type = 'error' AND item.status = 'failed'
        AND item.node_id IS json_extract(b.payload_json, '$.rootNodeId')
      ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
      LIMIT 1
    )
)`;

/** The run thread `t`'s shell presents, whose `requested_at` is the rank key; null when none. */
export const shellRunIdSql = (sql: SqlClient.SqlClient): Statement.Fragment =>
  sql`coalesce(${usageLimitRun(sql, "run_id")}, ${presentedRunId(sql)})`;

export type OwnedRunRow = {
  readonly threadId: ThreadId;
  readonly taskId: ScheduledTaskId;
  readonly resultSequence: number;
  readonly archived: boolean;
  readonly rankAt: string;
  readonly inChatList: boolean;
  /**
   * 1 for the task's newest unarchived run; null when archived. Chat-list runs rank only among
   * themselves. Counts only the rows read.
   */
  readonly position: number | null;
};

interface OwnedRunSqlRow {
  readonly thread_id: string;
  readonly task_id: string;
  readonly result_sequence: number;
  readonly archived: number;
  readonly rank_at: string;
  readonly in_chat_list: number;
  readonly position: number | null;
}

/**
 * Scheduled runs: threads a task's scheduler created (design 5.5). `forTask` also counts that
 * task when its row is gone; `threadIds` and `sinceSequence` (receipt result sequence) narrow
 * the rows, and positions then rank only among them.
 */
export const readOwnedRuns = Effect.fn("ScheduledRunOwnership.readOwnedRuns")(function* (
  options: {
    readonly forTask?: ScheduledTaskId;
    readonly threadIds?: ReadonlyArray<ThreadId>;
    readonly sinceSequence?: number;
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<OwnedRunSqlRow>`
    WITH ${launchReceipts(sql, options)},
    -- Materialized so the rank key's lookup runs once per row, not again for the window.
    owned AS MATERIALIZED (
      SELECT x.thread_id, x.task_id, x.result_sequence, t.archived_at IS NOT NULL AS archived,
        coalesce(
          ${usageLimitRun(sql, "requested_at")},
          ${presentedRunRequestedAt(sql)},
          t.created_at
        ) AS rank_at,
        ${inChatListSql(sql, sql.literal("x.thread_id"))} AS in_chat_list
      ${ownedLaunches(sql)}${
        options.forTask === undefined ? sql`` : sql` AND x.task_id = ${options.forTask}`
      }
    )
    SELECT thread_id, task_id, result_sequence, archived, rank_at, in_chat_list,
      CASE WHEN archived THEN NULL
        ELSE row_number() OVER (
          PARTITION BY task_id, archived, in_chat_list ORDER BY rank_at DESC, thread_id DESC
        )
      END AS position
    FROM owned
  `;
  return rows.map((row): OwnedRunRow => ({
    threadId: ThreadId.make(row.thread_id),
    taskId: ScheduledTaskId.make(row.task_id),
    resultSequence: row.result_sequence,
    archived: row.archived === 1,
    rankAt: row.rank_at,
    inChatList: row.in_chat_list === 1,
    position: row.position,
  }));
});

export type ScheduledRunOwnershipState = {
  readonly owned: ReadonlySet<ThreadId>;
  readonly retained: ReadonlySet<ThreadId>;
  readonly omittable: ReadonlySet<ThreadId>;
};

export const EMPTY_SCHEDULED_RUN_OWNERSHIP: ScheduledRunOwnershipState = {
  owned: new Set(),
  retained: new Set(),
  omittable: new Set(),
};

export const toOwnershipState = (rows: ReadonlyArray<OwnedRunRow>): ScheduledRunOwnershipState => {
  const owned = new Set<ThreadId>();
  const retained = new Set<ThreadId>();
  const omittable = new Set<ThreadId>();
  for (const row of rows) {
    // A run in the chat list behaves as an ordinary chat.
    if (row.inChatList) continue;
    owned.add(row.threadId);
    if (row.position !== null && row.position <= SCHEDULED_RUN_NEWEST_KEPT) {
      retained.add(row.threadId);
    } else {
      omittable.add(row.threadId);
    }
  }
  return { owned, retained, omittable };
};
