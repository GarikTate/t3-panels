import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  EMPTY_SCHEDULED_RUN_OWNERSHIP,
  SCHEDULED_RUN_NEWEST_KEPT,
  ensureKeptThreadsTable,
  ownedRunThreadIdsSql,
  readChatListRuns,
  readOwnedRuns,
  recordKeptThread,
  toOwnershipState,
  writeChatListState,
} from "./scheduledRunOwnershipSql.ts";

const insertTask = (taskId: string, threadId: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
      task_id: taskId,
      title: "task",
      prompt: "Run task",
      enabled: 1,
      schedule_json: '{"type":"interval","everyMs":60000}',
      project_id: "p",
      thread_id: threadId,
      thread_mode: threadId === null ? "new_thread" : "continue",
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

const insertReceipt = (commandId: string, threadId: string, commandType = "thread.create") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_command_receipts
        (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
      SELECT ${commandId}, 'thread', ${threadId}, ${commandType}, '2026-11-01T00:00:00.000Z',
        coalesce(max(result_sequence), 0) + 1, 'accepted', NULL
      FROM orchestration_command_receipts
    `;
  });

/** A unique scheduled-run suffix for a test database. */
const nextLaunchSuffix = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ n: number }>`SELECT count(*) AS n FROM orchestration_command_receipts`;
  return `${1731700000000 + (row?.n ?? 0)}:scheduled`;
});

const insertThread = (
  threadId: string,
  input: { createdAt?: string; archived?: boolean; deleted?: boolean } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const createdAt = input.createdAt ?? "2026-11-01T00:00:00.000Z";
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "p",
      title: threadId,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: createdAt,
      updated_at: createdAt,
      archived_at: input.archived ? "2026-11-15T00:00:00.000Z" : null,
      deleted_at: input.deleted ? "2026-11-15T00:00:00.000Z" : null,
      payload_json: "{}",
    })}`;
  });

const insertRun = (runId: string, threadId: string, requestedAt: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: runId,
      thread_id: threadId,
      ordinal: 1,
      provider: "codex",
      status: "completed",
      requested_at: requestedAt,
      completed_at: requestedAt,
      payload_json: "{}",
    })}`;
  });

const insertMessage = (
  threadId: string,
  messageId: string,
  createdAt: string,
  payload: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${messageId}, ${threadId}, NULL, NULL, 'user', 0, ${createdAt}, ${createdAt},
        ${JSON.stringify(payload)})
    `;
  });

/** A thread a task's scheduler launched: its thread.create receipt plus the thread row. */
const schedulerRun = (
  taskId: string,
  threadId: string,
  input: { suffix?: string; createdAt?: string; archived?: boolean; deleted?: boolean } = {},
) =>
  Effect.gen(function* () {
    const suffix = input.suffix ?? (yield* nextLaunchSuffix);
    yield* insertReceipt(`scheduled-task:${taskId}:${suffix}`, threadId);
    yield* insertThread(threadId, input);
  });

const ownersOf = (rows: ReadonlyArray<{ threadId: string; taskId: string }>) =>
  Object.fromEntries(rows.map((row) => [row.threadId, row.taskId]));

/** Threads for "classifies" and the Settled fragment; returns the owned map. */
const seedClassification = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* ensureKeptThreadsTable();
  yield* insertTask("nt");
  yield* insertTask("uc");
  yield* schedulerRun("nt", "n1");
  yield* schedulerRun("nt", "n2", { suffix: "1731700000001:manual" });
  // An unbound continue task's first chat: bound, then unbound with its kept row.
  yield* schedulerRun("uc", "c1", { suffix: "1731700000002:manual" });
  yield* sql`UPDATE scheduled_tasks SET thread_id = 'c1', thread_mode = 'continue' WHERE task_id = 'uc'`;
  assert.notProperty(ownersOf(yield* readOwnedRuns()), "c1");
  yield* recordKeptThread(ThreadId.make("c1"), ScheduledTaskId.make("uc"));
  yield* sql`UPDATE scheduled_tasks SET thread_id = NULL WHERE task_id = 'uc'`;
  // An existing chat a task posts into carries only message receipts under the prefix.
  yield* insertReceipt("command:launch:e1", "e1");
  yield* insertThread("e1");
  yield* insertReceipt("scheduled-task:uc:1731700000003:manual", "e1", "message.dispatch");
  // A run whose initial message failed still has its thread.create receipt.
  yield* schedulerRun("nt", "f1", { suffix: "1731700000004:scheduled" });
  yield* insertReceipt("command:launch:m1", "m1");
  yield* insertThread("m1");
  yield* schedulerRun("nt", "d1", { deleted: true });
  yield* schedulerRun("gone", "g1", { suffix: "1731700000006:scheduled" });
  // A run in the chat list is still owned but settles like an ordinary chat.
  yield* writeChatListState(
    ThreadId.make("n1"),
    ScheduledTaskId.make("nt"),
    "in",
    "2026-11-02T00:00:00.000Z",
  );
});

it.effect("classifies scheduler-created threads (D1, E1, E14, G12)", () =>
  Effect.gen(function* () {
    yield* seedClassification;
    assert.deepEqual(ownersOf(yield* readOwnedRuns()), { n1: "nt", n2: "nt", f1: "nt" });
    assert.deepEqual(ownersOf(yield* readOwnedRuns({ forTask: ScheduledTaskId.make("gone") })), {
      g1: "gone",
    });
    assert.deepEqual(ownersOf(yield* readOwnedRuns({ forTask: ScheduledTaskId.make("uc") })), {});
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("resolves owners exactly", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* ensureKeptThreadsTable();
    const longId = "scheduled-task:command:mcp:x:schedule-task:recurring-test-ping-2026-11-15";
    for (const task of ["a", "a:1", "b", "b:webhook", longId]) yield* insertTask(task);
    yield* schedulerRun("a:1", "t-a1", { suffix: "1731700000000:manual" });
    yield* schedulerRun("a", "t-a", { suffix: "1731700000000:scheduled" });
    yield* schedulerRun("a", "t-hook", { suffix: "webhook:dlv-7" });
    yield* schedulerRun("a", "t-initial", { suffix: "1731700000000:manual:initial-message" });
    yield* schedulerRun("a", "t-nondigit", { suffix: "12x:manual" });
    yield* schedulerRun("a", "t-nosuffix", { suffix: "webhook:" });
    // Both "b" (webhook:…) and "b:webhook" (digits:scheduled) qualify; the longer id wins.
    yield* schedulerRun("b", "t-b", { suffix: "webhook:1731700000000:scheduled" });
    yield* schedulerRun(longId, "t-long", { suffix: "1731700000000:scheduled" });
    assert.deepEqual(ownersOf(yield* readOwnedRuns()), {
      "t-a1": "a:1",
      "t-a": "a",
      "t-hook": "a",
      "t-b": "b:webhook",
      "t-long": longId,
    });
    yield* sql`DELETE FROM scheduled_tasks WHERE task_id = 'a:1'`;
    assert.notProperty(ownersOf(yield* readOwnedRuns()), "t-a1");
    assert.deepEqual(ownersOf(yield* readOwnedRuns({ forTask: ScheduledTaskId.make("a") })), {
      "t-a": "a",
      "t-hook": "a",
    });
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const rankAt = (n: number) => `2026-11-01T00:00:0${n}.000Z`;

it.effect("keeps each task's five newest unarchived runs by rank key", () =>
  Effect.gen(function* () {
    yield* ensureKeptThreadsTable();
    yield* insertTask("a");
    yield* insertTask("b");
    for (let n = 1; n <= 7; n++) {
      yield* schedulerRun("a", `r${n}`, { archived: n === 7 });
      yield* insertRun(`run-r${n}`, `r${n}`, rankAt(n));
    }
    yield* schedulerRun("b", "b1");
    const rows = yield* readOwnedRuns();
    const state = toOwnershipState(rows);
    assert.equal(SCHEDULED_RUN_NEWEST_KEPT, 5);
    assert.deepEqual(toOwnershipState([]), EMPTY_SCHEDULED_RUN_OWNERSHIP);
    assert.deepEqual([...state.retained].toSorted(), ["b1", "r2", "r3", "r4", "r5", "r6"]);
    assert.deepEqual([...state.omittable].toSorted(), ["r1", "r7"]);
    assert.deepEqual(
      rows
        .filter((row) => row.taskId === "a")
        .toSorted((left, right) => left.threadId.localeCompare(right.threadId))
        .map((row) => [row.threadId, row.rankAt, row.archived, row.position]),
      [
        ["r1", rankAt(1), false, 6],
        ["r2", rankAt(2), false, 5],
        ["r3", rankAt(3), false, 4],
        ["r4", rankAt(4), false, 3],
        ["r5", rankAt(5), false, 2],
        ["r6", rankAt(6), false, 1],
        ["r7", rankAt(7), true, null],
      ],
    );
    // A thread without runs ranks by its creation time; equal keys fall back to thread id.
    yield* schedulerRun("b", "b2", { createdAt: "2026-11-01T00:00:00.000Z" });
    const b = (yield* readOwnedRuns({ forTask: ScheduledTaskId.make("b") })).map(
      (row): [string, number | null] => [row.threadId, row.position],
    );
    assert.deepEqual(b.toSorted(), [
      ["b1", 2],
      ["b2", 1],
    ]);
    // A run in the chat list holds no slot: the other six rank among themselves.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'r7'`;
    yield* writeChatListState(
      ThreadId.make("r1"),
      ScheduledTaskId.make("a"),
      "in",
      "2026-11-02T00:00:00.000Z",
    );
    const listed = (yield* readOwnedRuns({ forTask: ScheduledTaskId.make("a") })).filter(
      (row) => !row.inChatList,
    );
    assert.deepEqual(
      listed.map((row): [string, number | null] => [row.threadId, row.position]).toSorted(),
      [
        ["r2", 6],
        ["r3", 5],
        ["r4", 4],
        ["r5", 3],
        ["r6", 2],
        ["r7", 1],
      ],
    );
    const listedState = toOwnershipState(
      yield* readOwnedRuns({ forTask: ScheduledTaskId.make("a") }),
    );
    assert.deepEqual([...listedState.retained].toSorted(), ["r3", "r4", "r5", "r6", "r7"]);
    assert.deepEqual([...listedState.omittable], ["r2"]);
    assert.isFalse(listedState.owned.has(ThreadId.make("r1")));
    // The newest run moving in promotes the next one into the five.
    yield* writeChatListState(
      ThreadId.make("r7"),
      ScheduledTaskId.make("a"),
      "in",
      "2026-11-02T00:00:00.000Z",
    );
    const promoted = toOwnershipState(yield* readOwnedRuns({ forTask: ScheduledTaskId.make("a") }));
    assert.deepEqual([...promoted.retained].toSorted(), ["r2", "r3", "r4", "r5", "r6"]);
    assert.equal(promoted.omittable.size, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a run bound or kept by another task leaves its owner's list and promotes the next (R1)",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureKeptThreadsTable();
      yield* insertTask("A");
      yield* insertTask("B");
      for (let n = 1; n <= 7; n++) {
        yield* schedulerRun("A", `r${n}`);
        yield* insertRun(`run-r${n}`, `r${n}`, rankAt(n));
      }
      assert.deepEqual([...toOwnershipState(yield* readOwnedRuns()).omittable].toSorted(), [
        "r1",
        "r2",
      ]);
      // No application event: only the binding and the kept row change.
      yield* sql`UPDATE scheduled_tasks SET thread_id = 'r7', thread_mode = 'continue' WHERE task_id = 'B'`;
      yield* recordKeptThread(ThreadId.make("r6"), ScheduledTaskId.make("C"));
      const state = toOwnershipState(yield* readOwnedRuns());
      assert.deepEqual([...state.owned].toSorted(), ["r1", "r2", "r3", "r4", "r5"]);
      assert.deepEqual([...state.retained].toSorted(), ["r1", "r2", "r3", "r4", "r5"]);
      assert.equal(state.omittable.size, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "chat list: manual moves, genuine replies, and Move back until the next reply (.30)",
  () =>
    Effect.gen(function* () {
      yield* ensureKeptThreadsTable();
      yield* insertTask("t");
      for (let n = 1; n <= 6; n++) yield* schedulerRun("t", `r${n}`);
      const task = ScheduledTaskId.make("t");
      const day = (n: number) => `2026-11-0${n}T00:00:00.000Z`;
      const reply = (threadId: string, at: string) =>
        insertMessage(threadId, `${threadId}:reply:${at}`, at, { createdBy: "user" });
      yield* writeChatListState(ThreadId.make("r1"), task, "in", day(2));
      yield* reply("r2", day(2));
      // None of these is a genuine reply.
      yield* insertMessage("r3", "scheduled-task-message:t:1:scheduled", day(2), {
        createdBy: "user",
      });
      yield* insertMessage("r3", "r3:notification", day(2), {
        createdBy: "user",
        notification: { kind: "x" },
      });
      yield* insertMessage("r3", "r3:delegated", day(2), {
        createdBy: "user",
        delegatedCompletion: { taskId: "x" },
      });
      yield* insertMessage("r3", "r3:agent", day(2), { createdBy: "agent" });
      yield* reply("r4", day(2));
      yield* writeChatListState(ThreadId.make("r4"), task, "out", day(3));
      yield* reply("r5", day(2));
      yield* writeChatListState(ThreadId.make("r5"), task, "out", day(3));
      yield* reply("r5", day(4));
      yield* writeChatListState(ThreadId.make("r6"), task, "in", day(2));
      yield* writeChatListState(ThreadId.make("r6"), task, "out", day(3));

      const flags = Object.fromEntries(
        (yield* readOwnedRuns()).map((row) => [row.threadId, row.inChatList]),
      );
      assert.deepEqual(flags, { r1: true, r2: true, r3: false, r4: false, r5: true, r6: false });
      assert.deepEqual(yield* readChatListRuns(), ["r1", "r2", "r5"]);
      const state = toOwnershipState(yield* readOwnedRuns());
      for (const id of ["r1", "r2", "r5"]) {
        assert.isFalse(state.owned.has(ThreadId.make(id)));
        assert.isFalse(state.omittable.has(ThreadId.make(id)));
      }
      assert.deepEqual([...state.owned].toSorted(), ["r3", "r4", "r6"]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

it.effect("the rank key equals the shell's latestRunRequestedAt (port check)", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* ensureKeptThreadsTable();
    yield* insertTask("rank");
    const at = (minute: number) => DateTime.makeUnsafe(`2026-11-01T00:0${minute}:00.000Z`);
    const createThread = (key: string) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(`thread:${key}`);
        yield* insertReceipt(`scheduled-task:rank:${yield* nextLaunchSuffix}`, threadId);
        yield* store.apply({
          id: EventId.make(`event:${key}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: at(0),
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: threadId,
            projectId: ProjectId.make("project:rank"),
            title: key,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: at(0),
            updatedAt: at(0),
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        return threadId;
      });
    const addRun = (
      threadId: ThreadId,
      input: {
        ordinal: number;
        requestedAt: DateTime.Utc;
        status?: "completed" | "running" | "queued" | "failed";
        queueHeld?: boolean;
        prompt?: "idle-compaction";
      },
    ) =>
      Effect.gen(function* () {
        const runId = RunId.make(`${threadId}:run:${input.ordinal}`);
        const messageId = MessageId.make(`${threadId}:message:${input.ordinal}`);
        yield* store.apply({
          id: EventId.make(`${runId}:message`),
          type: "message.updated",
          threadId,
          occurredAt: input.requestedAt,
          payload: {
            createdBy: input.prompt === undefined ? "user" : "agent",
            creationSource: input.prompt === undefined ? "web" : "server",
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: input.prompt === undefined ? "Hello" : "/compact",
            attachments: [],
            streaming: false,
            createdAt: input.requestedAt,
            updatedAt: input.requestedAt,
          },
        });
        const status = input.status ?? "completed";
        yield* store.apply({
          id: EventId.make(`${runId}:created`),
          type: "run.created",
          threadId,
          runId,
          nodeId: NodeId.make(`${runId}:node`),
          driver,
          occurredAt: input.requestedAt,
          payload: {
            id: runId,
            threadId,
            ordinal: input.ordinal,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: status === "failed" ? NodeId.make(`${runId}:node`) : null,
            activeAttemptId: null,
            status,
            ...(input.queueHeld === undefined ? {} : { queueHeld: input.queueHeld }),
            requestedAt: input.requestedAt,
            startedAt: status === "queued" ? null : input.requestedAt,
            completedAt: status === "completed" || status === "failed" ? input.requestedAt : null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        return runId;
      });

    const plain = yield* createThread("plain");
    yield* addRun(plain, { ordinal: 1, requestedAt: at(1) });
    yield* addRun(plain, { ordinal: 2, requestedAt: at(2) });
    const held = yield* createThread("held");
    yield* addRun(held, { ordinal: 1, requestedAt: at(1) });
    yield* addRun(held, { ordinal: 2, requestedAt: at(3), status: "queued", queueHeld: true });
    const silent = yield* createThread("silent");
    yield* addRun(silent, { ordinal: 1, requestedAt: at(1) });
    yield* addRun(silent, {
      ordinal: 2,
      requestedAt: at(4),
      status: "running",
      prompt: "idle-compaction",
    });
    const failedCompaction = yield* createThread("failed-compaction");
    yield* addRun(failedCompaction, { ordinal: 1, requestedAt: at(1) });
    const compactionRun = yield* addRun(failedCompaction, {
      ordinal: 2,
      requestedAt: at(5),
      prompt: "idle-compaction",
    });
    yield* store.apply({
      id: EventId.make("event:failed-compaction:item"),
      type: "turn-item.updated",
      threadId: failedCompaction,
      runId: compactionRun,
      occurredAt: at(5),
      payload: {
        id: TurnItemId.make("item:failed-compaction"),
        threadId: failedCompaction,
        runId: compactionRun,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "compaction",
        driver,
        status: "failed",
        title: "Context compaction failed",
        summary: "Not enough messages to compact.",
        startedAt: at(5),
        completedAt: at(5),
        updatedAt: at(5),
      },
    });
    const noRuns = yield* createThread("no-runs");
    // A run that failed on a usage limit stays presented while a newer run waits unheld.
    const failWith = (
      threadId: ThreadId,
      failureClass: "usage_limit" | "provider_error",
      compactAfter = false,
    ) =>
      Effect.gen(function* () {
        const runId = yield* addRun(threadId, { ordinal: 1, requestedAt: at(1), status: "failed" });
        yield* store.apply({
          id: EventId.make(`${runId}:error`),
          type: "turn-item.updated",
          threadId,
          occurredAt: at(1),
          payload: {
            id: TurnItemId.make(`${runId}:error`),
            threadId,
            runId,
            nodeId: NodeId.make(`${runId}:node`),
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Run failed",
            startedAt: at(1),
            completedAt: at(1),
            updatedAt: at(1),
            type: "error",
            failure: {
              class: failureClass,
              message: "Plan limit reached.",
              code: null,
              retryable: null,
            },
          },
        });
        if (compactAfter) {
          yield* addRun(threadId, { ordinal: 2, requestedAt: at(2), prompt: "idle-compaction" });
        }
        yield* addRun(threadId, {
          ordinal: compactAfter ? 3 : 2,
          requestedAt: compactAfter ? at(7) : at(6),
          status: "queued",
        });
      });
    const usageLimit = yield* createThread("usage-limit");
    yield* failWith(usageLimit, "usage_limit");
    const otherFailure = yield* createThread("other-failure");
    yield* failWith(otherFailure, "provider_error");
    // A silent compaction ends after the limit, so the snapshot's last-ended run is not failed.
    const compactedAfterLimit = yield* createThread("compacted-after-limit");
    yield* failWith(compactedAfterLimit, "usage_limit", true);

    const rows = yield* readOwnedRuns();
    const threadIds = [
      plain,
      held,
      silent,
      failedCompaction,
      noRuns,
      usageLimit,
      otherFailure,
      compactedAfterLimit,
    ];
    assert.equal(rows.length, threadIds.length);
    for (const threadId of threadIds) {
      const shell = yield* store.getThreadShell(threadId);
      assert.isNotNull(shell);
      const expected = DateTime.formatIso(shell!.latestRunRequestedAt ?? shell!.createdAt);
      assert.equal(rows.find((row) => row.threadId === threadId)?.rankAt, expected, threadId);
      // Upstream's two shell paths differ there; clients read the SQL snapshot path checked above.
      if (threadId === compactedAfterLimit) continue;
      const memory = ProjectionStore.threadShellFromProjection(
        yield* store.getThreadProjection(threadId),
      );
      assert.equal(
        DateTime.formatIso(memory.latestRunRequestedAt ?? memory.createdAt),
        expected,
        threadId,
      );
    }
    // The cases differ, so the check cannot pass by every thread ranking the same way.
    assert.deepEqual(
      threadIds.map((threadId) => rows.find((row) => row.threadId === threadId)?.rankAt),
      [at(2), at(1), at(1), at(5), at(0), at(1), at(6), at(7)].map(DateTime.formatIso),
    );
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);

it.effect("the Settled fragment excludes exactly the owned runs", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedClassification;
    const owned = new Set(
      (yield* readOwnedRuns()).filter((row) => !row.inChatList).map((row) => row.threadId),
    );
    const all = yield* sql<{
      thread_id: string;
    }>`SELECT thread_id FROM orchestration_v2_projection_threads`;
    const kept = yield* sql<{ thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads t
      WHERE t.thread_id NOT IN ${ownedRunThreadIdsSql(sql)}
    `;
    assert.deepEqual(
      kept.map((row) => row.thread_id).toSorted(),
      all
        .map((row) => row.thread_id)
        .filter((threadId) => !owned.has(ThreadId.make(threadId)))
        .toSorted(),
    );
    assert.isAbove(owned.size, 0);
    assert.include(
      kept.map((row) => row.thread_id),
      "n1",
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("backfills the kept table from existing bindings and keeps writes idempotent", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* insertTask("bound", "t-bound");
    yield* insertTask("unbound");
    yield* ensureKeptThreadsTable();
    const kept = sql<{ thread_id: string; task_id: string }>`
      SELECT thread_id, task_id FROM scheduled_task_kept_threads ORDER BY thread_id
    `;
    assert.deepEqual(yield* kept, [{ thread_id: "t-bound", task_id: "bound" }]);
    yield* ensureKeptThreadsTable();
    yield* recordKeptThread(ThreadId.make("t-bound"), ScheduledTaskId.make("other"));
    yield* recordKeptThread(ThreadId.make("t-new"), ScheduledTaskId.make("unbound"));
    yield* recordKeptThread(ThreadId.make("t-new"), ScheduledTaskId.make("unbound"));
    assert.deepEqual(yield* kept, [
      { thread_id: "t-bound", task_id: "bound" },
      { thread_id: "t-new", task_id: "unbound" },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "port check: the hinted receipt index exists after migrating an empty database (E13)",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* ensureKeptThreadsTable();
      const statements: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (typeof query === "string") statements.push(query);
          };
          return span;
        },
      });
      yield* readOwnedRuns().pipe(Effect.withTracer(tracer));
      assert.equal(statements.length, 1);
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${statements[0]}`);
      assert.include(
        plan.map((row) => row.detail),
        "SEARCH r USING INDEX sqlite_autoindex_orchestration_command_receipts_1 (command_id>? AND command_id<?)",
      );
      assert.isTrue(
        plan.some((row) =>
          /SEARCH reply USING (COVERING )?INDEX orchestration_v2_projection_messages_\w+ \(thread_id=/.test(
            row.detail,
          ),
        ),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
