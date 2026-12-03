import { assert, it } from "@effect/vitest";
import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledRunOwnership from "./ScheduledRunOwnership.ts";
import * as ScheduledRunSettleReactor from "./ScheduledRunSettleReactor.ts";
import { ensureKeptThreadsTable, writeChatListState } from "./scheduledRunOwnershipSql.ts";

const UPDATED_AT = DateTime.makeUnsafe("2026-11-16T08:05:00.000Z");

const candidate = (
  threadId: ThreadId,
  overrides: Partial<ProjectionStore.ProjectionSettlementCandidate>,
): ProjectionStore.ProjectionSettlementCandidate => ({
  id: threadId,
  projectId: ProjectId.make("p"),
  branch: null,
  worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  linkedPullRequest: null,
  createdAt: DateTime.makeUnsafe("2026-11-16T08:00:00.000Z"),
  updatedAt: UPDATED_AT,
  archivedAt: null,
  settledOverride: null,
  pinnedAt: null,
  autoSettleDisabledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
  latestResumingMessageAt: null,
  status: "completed",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...overrides,
});

type Harness = {
  readonly enabled?: boolean;
  /** Upstream would not settle these (running, waiting on the user, ...). */
  readonly notCandidates?: ReadonlyArray<string>;
  readonly rejects?: ReadonlyArray<string>;
};

/** Mocks the orchestrator and projection reads; scheduler ownership and messages are real SQL. */
const withReactor = <A, E>(
  harness: Harness,
  body: (input: {
    readonly reactor: ScheduledRunSettleReactor.ScheduledRunSettleReactor["Service"];
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
  }) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const layer = ScheduledRunSettleReactor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(SqlClient.SqlClient, sql),
          Layer.mock(ScheduledRunOwnership.ScheduledRunOwnership)({
            enabled: Effect.succeed(harness.enabled ?? true),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getSettlementCandidates: (threadId) =>
              Effect.succeed(
                threadId === undefined || harness.notCandidates?.includes(threadId)
                  ? []
                  : [candidate(threadId, {})],
              ),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.empty,
            dispatch: (command) =>
              Effect.gen(function* () {
                if (command.type !== "thread.auto-settle") return yield* Effect.die("unexpected");
                if (harness.rejects?.includes(command.threadId)) {
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                  });
                }
                dispatched.push(command);
                yield* sql`
                  UPDATE orchestration_v2_projection_threads
                  SET payload_json = json_set(payload_json, '$.settledOverride', 'settled')
                  WHERE thread_id = ${command.threadId}
                `.pipe(Effect.orDie);
                return { sequence: dispatched.length, storedEvents: [] };
              }),
          }),
        ),
      ),
    );
    return yield* Effect.gen(function* () {
      const reactor = yield* ScheduledRunSettleReactor.ScheduledRunSettleReactor;
      return yield* body({ reactor, dispatched });
    }).pipe(Effect.provide(layer));
  });

const insertTask = (taskId: string, boundThreadId?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO scheduled_tasks ${sql.insert({
      task_id: taskId,
      title: "task",
      prompt: "Run task",
      enabled: 1,
      schedule_json: '{"type":"interval","everyMs":60000}',
      project_id: "p",
      thread_id: boundThreadId ?? null,
      thread_mode: boundThreadId === undefined ? "new_thread" : "continue",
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
      last_run_webhook_delivery_id: null,
      last_run_status: "never",
      last_run_error: null,
      run_count: 0,
    })}`;
  });

const fireKey = (taskId: string, i: number) => `${taskId}:${1731700000000 + i}:scheduled`;

/** A run the scheduler launched: its thread.create receipt, thread row and scheduled prompt. */
const launched = (taskId: string, i: number, threadId = `${taskId}-r${i}`) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_command_receipts
        (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
      SELECT ${`scheduled-task:${fireKey(taskId, i)}`}, 'thread', ${threadId}, 'thread.create',
        '2026-11-01T00:00:00.000Z', coalesce(max(result_sequence), 0) + 1, 'accepted', NULL
      FROM orchestration_command_receipts
    `;
    const createdAt = DateTime.formatIso(
      DateTime.makeUnsafe(Date.parse("2026-11-16T00:00:00.000Z") + i * 60_000),
    );
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "p",
      title: threadId,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: createdAt,
      updated_at: createdAt,
      archived_at: null,
      deleted_at: null,
      payload_json: "{}",
    })}`;
    yield* message(threadId, `scheduled-task-message:${fireKey(taskId, i)}`, { createdBy: "user" });
    return ThreadId.make(threadId);
  });

const message = (threadId: string, messageId: string, payload: Record<string, unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert({
      message_id: messageId,
      thread_id: threadId,
      run_id: null,
      node_id: null,
      role: "user",
      streaming: 0,
      created_at: "2026-11-16T09:00:00.000Z",
      updated_at: "2026-11-16T09:00:00.000Z",
      payload_json: JSON.stringify(payload),
    })}`;
  });

const completed = (threadId: ThreadId, runId = `run-${threadId}`) =>
  ({
    type: "run.updated",
    threadId,
    payload: { id: RunId.make(runId), status: "completed" },
  }) as unknown as OrchestrationV2DomainEvent;

const settledIds = (dispatched: ReadonlyArray<OrchestrationV2ServerCommand>) =>
  dispatched.map((command) => ("threadId" in command ? command.threadId : null));

it.effect("a finished run settles its task's older runs once, keeping the newest", () =>
  Effect.gen(function* () {
    yield* ensureKeptThreadsTable();
    yield* insertTask("t");
    const runs = [
      yield* launched("t", 1),
      yield* launched("t", 2),
      yield* launched("t", 3),
      yield* launched("t", 4),
    ];
    // r2 is in the chat list, so it is never settled (.30).
    yield* writeChatListState(
      runs[1]!,
      ScheduledTaskId.make("t"),
      "in",
      "2026-11-15T00:00:00.000Z",
    );
    yield* withReactor({}, ({ reactor, dispatched }) =>
      Effect.gen(function* () {
        yield* reactor.handle(completed(runs[3]!));
        yield* reactor.handle(completed(runs[3]!));
        assert.deepEqual(dispatched, [
          {
            type: "thread.auto-settle",
            commandId: CommandId.make(`server:scheduled-run-settle:t-r3:run-t-r4`),
            threadId: runs[2]!,
            snapshotAt: UPDATED_AT,
          },
          {
            type: "thread.auto-settle",
            commandId: CommandId.make(`server:scheduled-run-settle:t-r1:run-t-r4`),
            threadId: runs[0]!,
            snapshotAt: UPDATED_AT,
          },
        ]);
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("settles past 50 runs and keeps the newest", () =>
  Effect.gen(function* () {
    yield* ensureKeptThreadsTable();
    yield* insertTask("t");
    const runs: Array<ThreadId> = [];
    for (let i = 0; i < 55; i++) runs.push(yield* launched("t", i));
    yield* withReactor({}, ({ reactor, dispatched }) =>
      Effect.gen(function* () {
        yield* reactor.handle(completed(runs[54]!));
        assert.deepEqual(settledIds(dispatched).toSorted(), runs.slice(0, 54).toSorted());
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a reply or a hand un-settle keeps a run; a delegated completion or notification does not",
  () =>
    Effect.gen(function* () {
      yield* ensureKeptThreadsTable();
      yield* insertTask("t");
      const replied = yield* launched("t", 1);
      const delegated = yield* launched("t", 2);
      const notified = yield* launched("t", 3);
      const approvalFeedback = yield* launched("t", 4);
      // Un-settled by hand, then a delegated completion's turn cleared settledOverride.
      const unsettled = yield* launched("t", 5);
      const newest = yield* launched("t", 6);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET payload_json = '{"settledOverride":null,"unsettledAt":"2026-11-16T09:00:00.000Z"}'
      WHERE thread_id = ${unsettled}
    `;
      yield* message(unsettled, "m-unsettled-delegated", {
        createdBy: "agent",
        delegatedCompletion: { parentRunId: "y", generation: 1 },
      });
      yield* message(replied, "m-reply", { createdBy: "user" });
      yield* message(delegated, "m-delegated", {
        createdBy: "user",
        delegatedCompletion: { parentRunId: "x", generation: 1 },
      });
      yield* message(delegated, "m-agent", { createdBy: "agent" });
      yield* message(notified, "m-notified", {
        createdBy: "user",
        notification: { outcome: "updated" },
      });
      yield* message(approvalFeedback, "m-feedback", {
        createdBy: "user",
        creationSource: "server",
      });
      yield* withReactor({}, ({ reactor, dispatched }) =>
        Effect.gen(function* () {
          yield* reactor.handle(completed(newest));
          assert.deepEqual(settledIds(dispatched).toSorted(), [delegated, notified].toSorted());
        }),
      );
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a rejected settle is skipped and the rest of the batch still settles", () =>
  Effect.gen(function* () {
    yield* ensureKeptThreadsTable();
    yield* insertTask("t");
    const runs = [
      yield* launched("t", 1),
      yield* launched("t", 2),
      yield* launched("t", 3),
      yield* launched("t", 4),
    ];
    yield* withReactor(
      { rejects: [runs[2]!], notCandidates: [runs[1]!] },
      ({ reactor, dispatched }) =>
        Effect.gen(function* () {
          yield* reactor.handle(completed(runs[3]!));
          assert.deepEqual(settledIds(dispatched), [runs[0]!]);
        }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a bound task's run, another task's runs, and the setting off settle nothing", () =>
  Effect.gen(function* () {
    yield* ensureKeptThreadsTable();
    yield* insertTask("t");
    const runs = [yield* launched("t", 1), yield* launched("t", 2)];
    yield* insertTask("other");
    const other = yield* launched("other", 1);
    yield* insertTask("bound", "bound-chat");
    yield* launched("bound", 1, "bound-chat");
    yield* withReactor({ enabled: false }, ({ reactor, dispatched }) =>
      Effect.gen(function* () {
        yield* reactor.handle(completed(runs[1]!));
        assert.deepEqual(dispatched, []);
      }),
    );
    yield* withReactor({}, ({ reactor, dispatched }) =>
      Effect.gen(function* () {
        yield* reactor.handle(completed(ThreadId.make("bound-chat")));
        yield* reactor.handle(completed(other));
        assert.deepEqual(dispatched, []);
      }),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
