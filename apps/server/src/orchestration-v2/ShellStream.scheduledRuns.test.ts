import { assert, it } from "@effect/vitest";
import {
  type OrchestrationV2ThreadShell,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledRunOwnership from "../scheduledTasks/ScheduledRunOwnership.ts";
import { writeChatListState } from "../scheduledTasks/scheduledRunOwnershipSql.ts";
import * as ServerSettings from "../serverSettings.ts";
import { loadSubscriberShellSnapshot } from "./ShellStream.ts";

const layerTest = ScheduledRunOwnership.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      SqlitePersistence.layerMemory,
      ServerSettings.ServerSettingsService.layerTest({ t3PanelsScheduled: true }),
      Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
    ),
  ),
);

const DAY = 86_400_000;

const shell = (
  id: string,
  settledDaysAgo: number | null,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) =>
  ({
    id: ThreadId.make(id),
    projectId: ProjectId.make("p"),
    archivedAt: null,
    status: "completed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    pinnedAt: null,
    snoozedUntil: null,
    settledOverride: settledDaysAgo === null ? null : "settled",
    settledAt: settledDaysAgo === null ? null : DateTime.makeUnsafe(-settledDaysAgo * DAY),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const insertTask = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
      task_id: taskId,
      title: "task",
      prompt: "Run task",
      enabled: 1,
      schedule_json: '{"type":"interval","everyMs":60000}',
      project_id: "p",
      thread_id: null,
      thread_mode: "new_thread",
      workspace_strategy_json: '{"type":"root"}',
      model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_by: "user",
      creation_source: "web",
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
      next_run_at: null,
      last_run_at: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}`;
  });

const rankAt = (minute: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(Date.UTC(2026, 10, 1, 0, minute)));

/** Run `r<n>` of task `taskId`: its launch receipt, its thread row, and a run requested at minute n. */
const insertRun = (taskId: string, n: number, ordinal = 1, requestedMinute = n) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = `r${n}`;
    if (ordinal === 1) {
      yield* sql`INSERT INTO orchestration_command_receipts ${sql.insert({
        command_id: `scheduled-task:${taskId}:${1731700000000 + n}:scheduled`,
        aggregate_kind: "thread",
        aggregate_id: threadId,
        command_type: "thread.create",
        accepted_at: rankAt(n),
        result_sequence: n,
        status: "accepted",
        error: null,
      })}`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
        thread_id: threadId,
        project_id: "p",
        title: threadId,
        default_provider: "codex",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_at: rankAt(n),
        updated_at: rankAt(n),
        archived_at: null,
        deleted_at: null,
        payload_json: "{}",
      })}`;
    }
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: `${threadId}:run:${ordinal}`,
      thread_id: threadId,
      ordinal,
      provider: "codex",
      status: "completed",
      requested_at: rankAt(requestedMinute),
      completed_at: rankAt(requestedMinute),
      payload_json: "{}",
    })}`;
  });

const seedRuns = (taskId: string, count: number) =>
  Effect.gen(function* () {
    yield* insertTask(taskId);
    for (let n = 1; n <= count; n++) yield* insertRun(taskId, n);
  });

const trimmedOptions = { omitIdleSubagents: true, omitOlderSettled: true };

/** The subscriber snapshot over in-memory shells, with ownership read from the test database. */
const snapshotOf = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  options: {
    readonly omitIdleSubagents: boolean;
    readonly omitOlderSettled: boolean;
  } = trimmedOptions,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
    const ownershipReads: Array<boolean> = [];
    const requested: Array<ThreadId> = [];
    const { snapshot } = yield* loadSubscriberShellSnapshot({
      sql,
      listShellIndex: Effect.succeed(
        threads.map((thread) => ({
          ...thread,
          mayBeLive: thread.activityRunStatus !== null,
          hasRemoteTasks: false,
        })),
      ),
      readThreads: (threadIds) => {
        requested.push(...(threadIds ?? []));
        return Effect.succeed(
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: threads.filter((thread) => threadIds?.includes(thread.id) ?? true),
            archivedThreads: [],
          }),
        );
      },
      listProjects: Effect.succeed([]),
      latestSequence: Effect.succeed(0),
      // Records whether the read runs inside the snapshot's own transaction on its client.
      readScheduledRuns: SqlClient.SqlClient.pipe(
        Effect.flatMap((client) => Effect.serviceOption(client.transactionService)),
        Effect.tap((transaction) =>
          Effect.sync(() => ownershipReads.push(Option.isSome(transaction))),
        ),
        Effect.andThen(ownership.snapshotState),
      ),
      options,
    });
    return {
      ids: snapshot.threads.map((thread) => thread.id),
      counts: snapshot.olderSettled?.counts,
      ownershipReads,
      requested,
    };
  });

it.effect("30 settled runs do not push 3 settled chats out of the newest 25 (E3)", () =>
  Effect.gen(function* () {
    yield* seedRuns("a", 30);
    const runs = Array.from({ length: 30 }, (_, index) => shell(`r${index + 1}`, 1));
    const chats = [shell("c1", 10), shell("c2", 11), shell("c3", 12)];
    const result = yield* snapshotOf([...chats, ...runs]);
    assert.deepEqual(result.ids, ["c1", "c2", "c3", "r26", "r27", "r28", "r29", "r30"]);
    assert.deepEqual(result.counts, []);
    assert.deepEqual(result.ownershipReads, [true]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a task's five retained runs stay even when older than 25 ordinary settled chats (P8)",
  () =>
    Effect.gen(function* () {
      yield* seedRuns("a", 7);
      const chats = Array.from({ length: 25 }, (_, index) => shell(`c${index}`, 1));
      const runs = Array.from({ length: 7 }, (_, index) => shell(`r${index + 1}`, 30));
      const result = yield* snapshotOf([...chats, ...runs, shell("old", 40)]);
      assert.deepEqual(result.ids, [...chats.map((chat) => chat.id), "r3", "r4", "r5", "r6", "r7"]);
      // The old chat is counted for paging; scheduled runs never are.
      assert.deepEqual(result.counts, [{ projectId: ProjectId.make("p"), count: 1 }]);
    }).pipe(Effect.provide(layerTest)),
);

const omittableCases = [
  shell("r1", null),
  shell("r2", 1),
  shell("r3", 1, { pinnedAt: DateTime.makeUnsafe(0) }),
  shell("r4", null, { snoozedUntil: DateTime.makeUnsafe(DAY) }),
  shell("r5", null, { activityRunStatus: "running", status: "running" }),
  ...Array.from({ length: 5 }, (_, index) => shell(`r${index + 6}`, null)),
];

it.effect(
  "a task's 6th and older runs by rank key stay out, settled or not, unless pinned, snoozed or live (J7, K1)",
  () =>
    Effect.gen(function* () {
      yield* seedRuns("a", 10);
      const result = yield* snapshotOf(omittableCases);
      assert.deepEqual(result.ids, ["r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10"]);
      // The dropped runs are never read or decoded.
      assert.notIncludeMembers(result.requested, ["r1", "r2"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a subscriber without omitOlderSettled gets every run (K6)", () =>
  Effect.gen(function* () {
    yield* seedRuns("a", 10);
    const result = yield* snapshotOf(omittableCases, {
      omitIdleSubagents: true,
      omitOlderSettled: false,
    });
    assert.deepEqual(
      result.ids,
      omittableCases.map((thread) => thread.id),
    );
    assert.deepEqual(result.ownershipReads, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a snapshot right after a run is archived or bound elsewhere has the promoted run (K3, R1)",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedRuns("a", 8);
      yield* insertTask("b");
      let threads = Array.from({ length: 8 }, (_, index) => shell(`r${index + 1}`, null));
      assert.deepEqual((yield* snapshotOf(threads)).ids, ["r4", "r5", "r6", "r7", "r8"]);

      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${rankAt(60)} WHERE thread_id = 'r8'`;
      threads = threads.filter((thread) => thread.id !== "r8");
      assert.deepEqual((yield* snapshotOf(threads)).ids, ["r3", "r4", "r5", "r6", "r7"]);

      yield* sql`UPDATE scheduled_tasks SET thread_id = 'r7', thread_mode = 'continue' WHERE task_id = 'b'`;
      const bound = yield* snapshotOf(threads);
      assert.deepEqual(bound.ids, ["r2", "r3", "r4", "r5", "r6", "r7"]);
      assert.deepEqual(bound.ownershipReads, [true]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a user turn in an older run makes it newest and keeps it in the shell (G2, K1)", () =>
  Effect.gen(function* () {
    yield* seedRuns("a", 6);
    const threads = Array.from({ length: 6 }, (_, index) => shell(`r${index + 1}`, null));
    assert.deepEqual((yield* snapshotOf(threads)).ids, ["r2", "r3", "r4", "r5", "r6"]);
    yield* insertRun("a", 1, 2, 30);
    assert.deepEqual((yield* snapshotOf(threads)).ids, ["r1", "r3", "r4", "r5", "r6"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a run in the chat list stays in the shell past the newest five and counts toward Settled (.30)",
  () =>
    Effect.gen(function* () {
      yield* seedRuns("a", 7);
      yield* writeChatListState(
        ThreadId.make("r1"),
        ScheduledTaskId.make("a"),
        "in",
        "2026-11-02T00:00:00.000Z",
      );
      const runs = Array.from({ length: 7 }, (_, index) =>
        shell(`r${index + 1}`, index === 0 ? 40 : null),
      );
      const chats = Array.from({ length: 25 }, (_, index) => shell(`c${index}`, 1));
      const result = yield* snapshotOf([...chats, ...runs]);
      // r1 is now an ordinary settled chat: older than the 25 newest, so paged and counted.
      assert.notInclude(result.ids, ThreadId.make("r1"));
      assert.notInclude(result.ids, ThreadId.make("r2"));
      assert.includeMembers(result.ids, ["r3", "r4", "r5", "r6", "r7"]);
      assert.deepEqual(result.counts, [{ projectId: ProjectId.make("p"), count: 1 }]);
      // Unsettled, r1 stays in the shell even though it is the task's oldest run.
      const unsettled = yield* snapshotOf([shell("r1", null), ...runs.slice(1)]);
      assert.include(unsettled.ids, ThreadId.make("r1"));
    }).pipe(Effect.provide(layerTest)),
);
