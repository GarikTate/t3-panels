import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import { listScheduledTaskRunThreads } from "./ScheduledTaskRunHistory.ts";
import {
  SCHEDULED_RUN_NEWEST_KEPT,
  ensureKeptThreadsTable,
  readOwnedRuns,
} from "./scheduledRunOwnershipSql.ts";

const insertTask = (
  taskId: string,
  input: {
    threadId?: string;
    lastRunStatus?: string;
    lastRunAt?: string;
    webhookDeliveryId?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
      task_id: taskId,
      title: "task",
      prompt: "Run task",
      enabled: 1,
      schedule_json: '{"type":"interval","everyMs":60000}',
      project_id: "p",
      thread_id: input.threadId ?? null,
      thread_mode: input.threadId === undefined ? "new_thread" : "continue",
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "web",
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
      next_run_at: null,
      last_run_at: input.lastRunAt ?? null,
      last_run_webhook_delivery_id: input.webhookDeliveryId ?? null,
      last_run_status: input.lastRunStatus ?? "never",
      last_run_error: null,
      run_count: 0,
    })}`;
  });

const insertThread = (
  threadId: string,
  input: { createdAt?: string; lastVisitedAt?: string; archived?: boolean; deleted?: boolean } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const createdAt = input.createdAt ?? "2026-11-01T00:00:00.000Z";
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "p",
      title: `Title ${threadId}`,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: createdAt,
      updated_at: createdAt,
      archived_at: input.archived ? "2026-11-15T00:00:00.000Z" : null,
      deleted_at: input.deleted ? "2026-11-15T00:00:00.000Z" : null,
      payload_json: JSON.stringify({ lastVisitedAt: input.lastVisitedAt ?? null }),
    })}`;
  });

const insertRun = (
  runId: string,
  threadId: string,
  input: { ordinal?: number; status: string; requestedAt: string; completedAt?: string },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: runId,
      thread_id: threadId,
      ordinal: input.ordinal ?? 1,
      provider: "codex",
      status: input.status,
      requested_at: input.requestedAt,
      completed_at: input.completedAt ?? null,
      payload_json: "{}",
    })}`;
  });

const insertReceipt = (commandId: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_command_receipts
        (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
      SELECT ${commandId}, 'thread', ${threadId}, 'thread.create', '2026-11-01T00:00:00.000Z',
        coalesce(max(result_sequence), 0) + 1, 'accepted', NULL
      FROM orchestration_command_receipts
    `;
  });

/** A thread a task's scheduler launched: its thread.create receipt plus the thread row. */
const launched = (
  taskId: string,
  threadId: string,
  input: Parameters<typeof insertThread>[1] & { suffix?: string } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      n: number;
    }>`SELECT count(*) AS n FROM orchestration_command_receipts`;
    const suffix = input.suffix ?? `${1731700000000 + (row?.n ?? 0)}:scheduled`;
    yield* insertReceipt(`scheduled-task:${taskId}:${suffix}`, threadId);
    yield* insertThread(threadId, input);
  });

const minute = (i: number) =>
  `2026-11-02T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;

const taskA = ScheduledTaskId.make("a");

it.effect("pages a task's runs by 50 newest first and pins the bound chat once (E4, J12)", () =>
  Effect.gen(function* () {
    yield* ensureKeptThreadsTable();
    yield* insertTask("a", { threadId: "bound" });
    yield* launched("a", "bound");
    const runIds = Array.from({ length: 51 }, (_, i) => `r${String(i).padStart(2, "0")}`);
    for (const [i, threadId] of runIds.entries()) {
      yield* launched("a", threadId, { createdAt: minute(i) });
    }

    const first = yield* listScheduledTaskRunThreads({ id: taskA });
    assert.deepEqual(
      first.threads.map((row) => row.threadId),
      ["bound", ...runIds.slice(1).toReversed()],
    );
    assert.deepEqual(first.nextCursor, { lastRunAt: minute(1), threadId: ThreadId.make("r01") });
    assert.isTrue(first.truncated);

    const second = yield* listScheduledTaskRunThreads({ id: taskA, cursor: first.nextCursor! });
    assert.deepEqual(
      second.threads.map((row) => row.threadId),
      ["r00"],
    );
    assert.isNull(second.nextCursor);
    assert.isFalse(second.truncated);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("lists a run whose first message never dispatched as failed (G3, J11)", () =>
  Effect.gen(function* () {
    yield* ensureKeptThreadsTable();
    // The launch of f1 created its thread, but no `:initial-message` receipt and no run followed.
    yield* insertTask("a", { lastRunStatus: "succeeded", lastRunAt: "2026-11-14T10:00:00.000Z" });
    yield* launched("a", "f1", { suffix: "1731578400000:scheduled" });
    // Task b is still launching f2; f3 was an earlier launch of b that never dispatched.
    yield* insertTask("b", { lastRunStatus: "running", lastRunAt: "2026-11-14T10:00:00.000Z" });
    yield* launched("b", "f2", { suffix: `${Date.parse("2026-11-14T10:00:00.000Z")}:manual` });
    yield* launched("b", "f3", { suffix: `${Date.parse("2026-11-14T09:00:00.000Z")}:scheduled` });
    yield* launched("b", "f4", { suffix: `${Date.parse("2026-11-14T08:00:00.000Z")}:scheduled` });
    yield* insertRun("run-f4", "f4", {
      status: "completed",
      requestedAt: "2026-11-14T08:00:01.000Z",
      completedAt: "2026-11-14T08:05:00.000Z",
    });
    // A webhook launch carries its delivery id instead of a time.
    yield* insertTask("w", {
      lastRunStatus: "running",
      lastRunAt: "2026-11-14T10:00:00.000Z",
      webhookDeliveryId: "dlv-1",
    });
    yield* launched("w", "w1", { suffix: "webhook:dlv-1" });
    yield* launched("w", "w0", { suffix: "webhook:dlv-0" });

    const statuses = (id: string) =>
      listScheduledTaskRunThreads({ id: ScheduledTaskId.make(id) }).pipe(
        Effect.map((result) =>
          Object.fromEntries(result.threads.map((row) => [row.threadId, row.status])),
        ),
      );
    assert.deepEqual(yield* statuses("a"), { f1: "failed" });
    assert.deepEqual(yield* statuses("b"), { f2: "running", f3: "failed", f4: "succeeded" });
    assert.deepEqual(yield* statuses("w"), { w1: "running", w0: "failed" });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "includes settled and archived runs, drops deleted ones and chats the task was bound to long ago",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureKeptThreadsTable();
      yield* insertTask("a");
      // Unread follows the sidebar (Sidebar.logic.ts hasUnseenCompletion / hasUnseenFailure).
      yield* launched("a", "t-live");
      yield* insertRun("run-live", "t-live", {
        status: "running",
        requestedAt: "2026-11-13T20:03:00.000Z",
      });
      yield* launched("a", "t-done", { lastVisitedAt: "2026-11-12T20:00:00.000Z" });
      yield* insertRun("run-done", "t-done", {
        status: "completed",
        requestedAt: "2026-11-12T20:03:00.000Z",
        completedAt: "2026-11-12T20:05:00.000Z",
      });
      yield* launched("a", "t-failed");
      yield* insertRun("run-failed", "t-failed", {
        status: "failed",
        requestedAt: "2026-11-11T20:03:00.000Z",
        completedAt: "2026-11-11T20:04:00.000Z",
      });
      yield* launched("a", "t-cancel");
      yield* insertRun("run-cancel", "t-cancel", {
        status: "rolled_back",
        requestedAt: "2026-11-10T20:03:00.000Z",
        completedAt: "2026-11-10T20:04:00.000Z",
      });
      // Archived and settled long ago, then a later turn the user typed: the rank follows it.
      yield* launched("a", "t-archived", {
        archived: true,
        lastVisitedAt: "2026-11-14T21:00:00.000Z",
      });
      yield* insertRun("run-archived", "t-archived", {
        status: "completed",
        requestedAt: "2026-11-01T20:03:00.000Z",
        completedAt: "2026-11-01T20:05:00.000Z",
      });
      yield* insertRun("run-archived-later", "t-archived", {
        ordinal: 2,
        status: "completed",
        requestedAt: "2026-11-14T09:00:00.000Z",
        completedAt: "2026-11-14T09:05:00.000Z",
      });
      yield* launched("a", "t-deleted", { deleted: true });
      // The task's first chat, bound long ago and since unbound: kept, so a normal chat now.
      yield* launched("a", "t-old-bound");
      yield* sql`
        INSERT INTO scheduled_task_kept_threads (thread_id, task_id, kept_at)
        VALUES ('t-old-bound', 'a', '2026-11-02T00:00:00.000Z')
      `;

      const result = yield* listScheduledTaskRunThreads({ id: taskA });
      assert.deepEqual(
        result.threads.map((row) => [row.threadId, row.status, row.unread, row.archived]),
        [
          ["t-archived", "succeeded", false, true],
          ["t-live", "running", false, false],
          ["t-done", "succeeded", true, false],
          ["t-failed", "failed", true, false],
          ["t-cancel", "cancelled", false, false],
        ],
      );
      assert.equal(result.threads[0]!.lastRunAt, "2026-11-14T09:00:00.000Z");
      assert.equal(result.threads[0]!.runId, "run-archived-later");
      assert.isNull(result.nextCursor);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("unarchivedOnly returns the five the sidebar shows, without the bound chat", () =>
  Effect.gen(function* () {
    yield* ensureKeptThreadsTable();
    yield* insertTask("a", { threadId: "bound" });
    yield* insertThread("bound", { createdAt: minute(99) });
    for (const [threadId, at, archived] of [
      ["u1", minute(1), false],
      ["u2", minute(2), false],
      ["u3a", minute(3), false],
      ["u3b", minute(3), false],
      ["u4", minute(4), true],
      ["u5", minute(5), false],
      ["u6", minute(6), false],
    ] as const) {
      yield* launched("a", threadId, { createdAt: at, archived });
    }

    const result = yield* listScheduledTaskRunThreads({
      id: taskA,
      limit: 5,
      unarchivedOnly: true,
    });
    const shown = (yield* readOwnedRuns({ forTask: taskA }))
      .filter((row) => row.position !== null && row.position <= SCHEDULED_RUN_NEWEST_KEPT)
      .toSorted((left, right) => left.position! - right.position!)
      .map((row) => row.threadId);
    assert.deepEqual(
      result.threads.map((row) => row.threadId),
      shown,
    );
    assert.deepEqual(shown, ["u6", "u5", "u3b", "u3a", "u2"]);
    assert.deepEqual(result.nextCursor, { lastRunAt: minute(2), threadId: ThreadId.make("u2") });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("task a's history never lists task a:1's runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureKeptThreadsTable();
    yield* insertTask("a");
    yield* insertTask("a:1");
    yield* launched("a", "mine");
    yield* launched("a:1", "theirs-timed", { suffix: "1731700000000:manual" });
    yield* launched("a:1", "theirs-webhook", { suffix: "webhook:dlv" });

    const ids = listScheduledTaskRunThreads({ id: taskA }).pipe(
      Effect.map((result) => result.threads.map((row) => row.threadId)),
    );
    assert.deepEqual(yield* ids, ["mine"]);
    yield* sql`DELETE FROM scheduled_tasks WHERE task_id = 'a:1'`;
    assert.deepEqual(yield* ids, ["mine"]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("finds the thread a run launched through the command id the service dispatches", () =>
  Effect.gen(function* () {
    const dispatchedCommand = yield* Ref.make<string | undefined>(undefined);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          ServerSettings.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: (input) =>
              Ref.set(dispatchedCommand, input.commandId).pipe(
                Effect.as({ threadId: ThreadId.make("t-launched"), resumed: false } as never),
              ),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({}),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          NodeCrypto.layer,
          Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("scheduled-task:coupled");
      yield* service.upsert({
        id,
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      });
      yield* service.runNow({ id });

      // The launch's thread.create receipt carries the command id the service dispatched.
      const commandId = yield* Ref.get(dispatchedCommand);
      assert.isDefined(commandId);
      yield* insertReceipt(commandId!, "t-launched");
      yield* insertThread("t-launched");
      const { threads } = yield* service.listRunThreads({ id });
      assert.deepEqual(
        threads.map((t) => [t.threadId, t.status]),
        [["t-launched", "failed"]],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
