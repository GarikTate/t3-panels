import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as ScheduledRunOwnership from "./ScheduledRunOwnership.ts";
import { readOwnedRuns } from "./scheduledRunOwnershipSql.ts";
import { selectRunsToSettle } from "./ScheduledRunSettle.ts";

const threadIdsJson = (threadIds: ReadonlyArray<ThreadId>): string => JSON.stringify(threadIds);

/** When a scheduled run completes, settles the older runs of its task (t3PanelsScheduled). */
export class ScheduledRunSettleReactor extends Context.Service<
  ScheduledRunSettleReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/scheduledTasks/ScheduledRunSettleReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const ownership = yield* ScheduledRunOwnership.ScheduledRunOwnership;
  const sql = yield* SqlClient.SqlClient;

  /** The unarchived runs of the completed run's task; none when that thread is no run. */
  const readTaskRuns = Effect.fn("ScheduledRunSettleReactor.readTaskRuns")(
    function* (threadId: ThreadId) {
      const [owner] = yield* readOwnedRuns({ threadIds: [threadId] });
      if (owner === undefined) return [];
      const owned = yield* readOwnedRuns({ forTask: owner.taskId });
      const listed = new Set(owned.filter((row) => row.inChatList).map((row) => row.threadId));
      const ids = threadIdsJson(owned.filter((row) => !row.archived).map((row) => row.threadId));
      const threads = yield* sql<{
        thread_id: string;
        created_at: string;
        settled: number;
        unsettled_by_hand: number;
      }>`
        SELECT thread_id, created_at,
          json_extract(payload_json, '$.settledOverride') IS NOT NULL AS settled,
          json_extract(payload_json, '$.unsettledAt') IS NOT NULL AS unsettled_by_hand
        FROM orchestration_v2_projection_threads
        WHERE thread_id IN (SELECT value FROM json_each(${ids}))
      `;
      const messages = yield* sql<{ thread_id: string; message_id: string }>`
        SELECT thread_id, message_id FROM orchestration_v2_projection_messages
        WHERE thread_id IN (SELECT value FROM json_each(${ids}))
          AND role = 'user'
          AND json_extract(payload_json, '$.createdBy') = 'user'
          AND json_extract(payload_json, '$.notification') IS NULL
          AND json_extract(payload_json, '$.delegatedCompletion') IS NULL
      `;
      return threads.map((row) => {
        const threadId = ThreadId.make(row.thread_id);
        return {
          threadId,
          createdAt: row.created_at,
          settled: row.settled === 1,
          unsettledByHand: row.unsettled_by_hand === 1,
          inChatList: listed.has(threadId),
          userMessageIds: messages
            .filter((message) => message.thread_id === row.thread_id)
            .map((message) => message.message_id),
        };
      });
    },
    sql.withTransaction,
    Effect.provideService(SqlClient.SqlClient, sql),
    NodeSqliteClient.readOnly,
  );

  const settleOlderRuns = Effect.fn("ScheduledRunSettleReactor.settleOlderRuns")(function* (
    threadId: ThreadId,
    triggerRunId: RunId,
  ) {
    const taskRuns = yield* readTaskRuns(threadId);
    // Settled and un-settled runs only count toward which run is newest.
    const runs = yield* Effect.forEach(taskRuns, (run) =>
      run.settled || run.unsettledByHand
        ? Effect.succeed({ ...run, candidate: null })
        : projections
            .getSettlementCandidates(run.threadId)
            .pipe(Effect.map(([candidate]) => ({ ...run, candidate: candidate ?? null }))),
    );
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    for (const thread of selectRunsToSettle(runs, nowMs)) {
      // Rejected when the thread changed since the read, so a reply that lands mid-settle wins.
      yield* engine
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make(`server:scheduled-run-settle:${thread.id}:${triggerRunId}`),
          threadId: thread.id,
          snapshotAt: thread.updatedAt,
        })
        .pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("settling an older scheduled run skipped", {
                threadId: thread.id,
                cause: Cause.pretty(cause),
              }),
          ),
        );
    }
  });

  // Runs for every domain event; all but a completed run return at once.
  const handle: ScheduledRunSettleReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type !== "run.updated" || event.payload.status !== "completed") return;
      if (!(yield* ownership.enabled)) return;
      yield* settleOlderRuns(event.threadId, event.payload.id);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("settling older scheduled runs failed", {
            threadId: event.threadId,
            cause: Cause.pretty(cause),
          }),
        ),
      ),
  );

  const start: ScheduledRunSettleReactor["Service"]["start"] = () =>
    forkParked(
      Stream.runForEach(engine.streamDomainEvents, handle).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("scheduled run settle event stream failed", { cause }),
        ),
      ),
    );

  return ScheduledRunSettleReactor.of({ start, handle });
});

export const layer = Layer.effect(ScheduledRunSettleReactor, make);
