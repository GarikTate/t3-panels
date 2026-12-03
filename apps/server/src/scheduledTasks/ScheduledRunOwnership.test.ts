import { assert, it } from "@effect/vitest";
import { RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledRunOwnership from "./ScheduledRunOwnership.ts";
import {
  EMPTY_SCHEDULED_RUN_OWNERSHIP,
  ensureKeptThreadsTable,
  recordKeptThread,
} from "./scheduledRunOwnershipSql.ts";

const LATEST_SEQUENCE = 40;

const layerFor = (on: boolean) =>
  ScheduledRunOwnership.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        ServerSettings.ServerSettingsService.layerTest({ t3PanelsScheduled: on }),
        Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
          latestApplicationSequence: Effect.succeed(LATEST_SEQUENCE),
        }),
      ),
    ),
  );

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

const insertThread = (threadId: string, deleted = false) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "p",
      title: threadId,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
      archived_at: null,
      deleted_at: deleted ? "2026-11-15T00:00:00.000Z" : null,
      payload_json: "{}",
    })}`;
  });

/** A thread a scheduler launched: the thread.create receipt at `sequence` plus the thread row. */
const schedulerRun = (
  taskId: string,
  threadId: string,
  input: { sequence: number; acceptedAt?: string; deleted?: boolean },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_command_receipts
        (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
      VALUES (${`scheduled-task:${taskId}:${1731700000000 + input.sequence}:scheduled`}, 'thread',
        ${threadId}, 'thread.create', ${input.acceptedAt ?? "2026-11-01T12:00:00.000Z"},
        ${input.sequence}, 'accepted', NULL)
    `;
    yield* insertThread(threadId, input.deleted ?? false);
  });

/** A run on `threadId` whose prompt message has `messageId` and a createdBy author. */
const runWithPrompt = (runId: string, threadId: string, messageId: string, createdBy: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES (${runId}, ${threadId}, 1, 'codex', 'completed', '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z', ${JSON.stringify({ userMessageId: messageId })})
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${messageId}, ${threadId}, ${runId}, NULL, 'user', 0,
        '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', ${JSON.stringify({ createdBy })})
    `;
  });

const ids = (rows: ReadonlyArray<{ readonly threadId: string }>) =>
  rows.map((row) => row.threadId).toSorted();

it.effect("pulls by commit sequence, not time (E8, G14)", () =>
  Effect.gen(function* () {
    const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
    yield* ensureKeptThreadsTable();
    yield* insertTask("nt");
    // Z and W share an accepted_at; D is deleted. Sequence, not time, orders the pulls.
    yield* schedulerRun("nt", "x", { sequence: 10, acceptedAt: "2026-11-01T12:00:00.000Z" });
    yield* schedulerRun("nt", "y", { sequence: 11, acceptedAt: "2026-11-01T11:00:00.000Z" });
    yield* schedulerRun("nt", "z", { sequence: 8, acceptedAt: "2026-11-01T10:00:00.000Z" });
    yield* schedulerRun("nt", "w", { sequence: 9, acceptedAt: "2026-11-01T10:00:00.000Z" });
    yield* schedulerRun("nt", "d", { sequence: 7, deleted: true });
    const first = yield* ownership.answer({});
    assert.deepEqual(ids(first.owned), ["w", "x", "y", "z"]);
    assert.equal(first.cursor, LATEST_SEQUENCE);
    yield* schedulerRun("nt", "v", { sequence: 12 });
    const next = yield* ownership.answer({ since: 11 });
    assert.deepEqual(ids(next.owned), ["v"]);
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("answers keyed thread and run questions with the trigger's author (E8)", () =>
  Effect.gen(function* () {
    const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
    yield* ensureKeptThreadsTable();
    yield* insertTask("nt");
    yield* schedulerRun("nt", "owned", { sequence: 10 });
    yield* insertThread("chat");
    yield* recordKeptThread(ThreadId.make("chat"), ScheduledTaskId.make("nt"));
    yield* runWithPrompt(
      "run-sched",
      "owned",
      "scheduled-task-message:nt:1731700000010:scheduled",
      "user",
    );
    yield* runWithPrompt("run-user", "chat", "message-typed", "user");
    const answer = yield* ownership.answer({
      threadIds: [ThreadId.make("owned"), ThreadId.make("chat"), ThreadId.make("nobody")],
      runIds: [RunId.make("run-sched"), RunId.make("run-user"), RunId.make("run-unknown")],
    });
    assert.deepEqual(answer.threads, [
      { threadId: ThreadId.make("owned"), taskId: ScheduledTaskId.make("nt"), archived: false },
      { threadId: ThreadId.make("chat"), taskId: null, archived: false },
      { threadId: ThreadId.make("nobody"), taskId: null, archived: false },
    ]);
    assert.deepEqual(answer.kept, [ThreadId.make("chat")]);
    assert.deepEqual(answer.runs, [
      { runId: RunId.make("run-sched"), scheduled: true, createdBy: "user" },
      { runId: RunId.make("run-user"), scheduled: false, createdBy: "user" },
      { runId: RunId.make("run-unknown"), scheduled: false, createdBy: null },
    ]);
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("archiving a run with no new dispatch flips its archived flag (J6)", () =>
  Effect.gen(function* () {
    const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
    const sql = yield* SqlClient.SqlClient;
    yield* ensureKeptThreadsTable();
    yield* insertTask("nt");
    yield* schedulerRun("nt", "r1", { sequence: 10 });
    const keyed = { threadIds: [ThreadId.make("r1")] };
    assert.equal((yield* ownership.answer(keyed)).threads[0]?.archived, false);
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = '2026-11-16T00:00:00.000Z' WHERE thread_id = 'r1'`;
    const after = yield* ownership.answer(keyed);
    assert.equal(after.threads[0]?.archived, true);
    assert.equal(after.owned[0]?.archived, true);
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("answers chatList in full on every pull; setChatList moves a run in and back (.30)", () =>
  Effect.gen(function* () {
    const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
    const sql = yield* SqlClient.SqlClient;
    yield* ensureKeptThreadsTable();
    yield* insertTask("nt");
    yield* schedulerRun("nt", "x", { sequence: 10 });
    assert.deepEqual((yield* ownership.answer({})).chatList, []);
    yield* ownership.setChatList({ threadId: ThreadId.make("x"), inChatList: true });
    assert.deepEqual((yield* ownership.answer({ since: LATEST_SEQUENCE })).chatList, [
      ThreadId.make("x"),
    ]);
    // set_at is compared as text with message created_at, so it must be the same ISO format.
    assert.deepEqual(yield* sql`SELECT set_at FROM scheduled_task_chat_list`, [
      { set_at: DateTime.formatIso(yield* DateTime.now) },
    ]);
    yield* ownership.setChatList({ threadId: ThreadId.make("x"), inChatList: false });
    assert.deepEqual((yield* ownership.answer({ since: LATEST_SEQUENCE })).chatList, []);
    yield* insertThread("chat");
    const refused = yield* ownership
      .setChatList({ threadId: ThreadId.make("chat"), inChatList: true })
      .pipe(Effect.flip);
    assert.equal(refused.message, "That chat is not a scheduled run.");
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("withChatListPushes re-reads once per chat-list change (.30)", () =>
  Effect.gen(function* () {
    const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
    yield* ensureKeptThreadsTable();
    yield* insertTask("nt");
    yield* schedulerRun("nt", "x", { sequence: 10 });
    const list = Stream.make("initial").pipe(
      Stream.tap(() => ownership.setChatList({ threadId: ThreadId.make("x"), inChatList: true })),
    );
    const seen = yield* ownership
      .withChatListPushes(list, Effect.succeed("again"))
      .pipe(Stream.take(2), Stream.runCollect);
    assert.deepEqual(Array.from(seen), ["initial", "again"]);
  }).pipe(Effect.provide(layerFor(true))),
);

it.effect("snapshotState is empty while off", () =>
  Effect.gen(function* () {
    const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
    yield* ensureKeptThreadsTable();
    yield* insertTask("nt");
    yield* schedulerRun("nt", "n1", { sequence: 10 });
    assert.isFalse(yield* ownership.enabled);
    assert.deepEqual(yield* ownership.snapshotState, EMPTY_SCHEDULED_RUN_OWNERSHIP);
  }).pipe(Effect.provide(layerFor(false))),
);

it.effect("snapshotState is exact while on, inside the caller's transaction", () =>
  Effect.gen(function* () {
    const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
    const sql = yield* SqlClient.SqlClient;
    yield* ensureKeptThreadsTable();
    yield* insertTask("nt");
    yield* schedulerRun("nt", "n1", { sequence: 10 });
    assert.isTrue(yield* ownership.enabled);
    assert.isTrue((yield* ownership.snapshotState).owned.has(ThreadId.make("n1")));
    // An upsert that binds the run to its task fires no event; the snapshot still sees it.
    const inTransaction = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE scheduled_tasks SET thread_id = 'n1', thread_mode = 'continue' WHERE task_id = 'nt'`;
        return yield* ownership.snapshotState;
      }),
    );
    assert.isFalse(inTransaction.owned.has(ThreadId.make("n1")));
  }).pipe(Effect.provide(layerFor(true))),
);
