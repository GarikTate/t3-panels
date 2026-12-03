import {
  OrchestrationV2Actor,
  RunId,
  ScheduledTaskError,
  type ScheduledRunChatListInput,
  type ScheduledRunOwnershipInput,
  type ScheduledRunOwnershipResult,
  ThreadId,
  isScheduledTaskMessageId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  EMPTY_SCHEDULED_RUN_OWNERSHIP,
  type ScheduledRunOwnershipState,
  ensureKeptThreadsTable,
  readChatListRuns,
  readOwnedRuns,
  toOwnershipState,
  writeChatListState,
} from "./scheduledRunOwnershipSql.ts";

const isActor = Schema.is(OrchestrationV2Actor);

const runIdsJson = (runIds: ReadonlyArray<RunId>): string => JSON.stringify(runIds);

interface TriggerRow {
  readonly run_id: string;
  readonly message_id: string | null;
  readonly created_by: string | null;
}

/** Which threads are scheduled runs. Stateless: every answer is one read of the database. */
export class ScheduledRunOwnership extends Context.Service<
  ScheduledRunOwnership,
  {
    /** The `t3PanelsScheduled` setting, read when asked. */
    readonly enabled: Effect.Effect<boolean>;
    /** Run inside the caller's read transaction so it sees exactly that snapshot's data. */
    readonly snapshotState: Effect.Effect<
      ScheduledRunOwnershipState,
      SqlError.SqlError,
      SqlClient.SqlClient
    >;
    readonly answer: (
      input: ScheduledRunOwnershipInput,
    ) => Effect.Effect<ScheduledRunOwnershipResult, ScheduledTaskError>;
    /** Moves an owned run into the chat list or back out to its task. */
    readonly setChatList: (
      input: ScheduledRunChatListInput,
    ) => Effect.Effect<void, ScheduledTaskError>;
    /** `list`, plus one `reread` after every chat-list move. */
    readonly withChatListPushes: <A, E, R>(
      list: Stream.Stream<A, E, R>,
      reread: Effect.Effect<A, E, R>,
    ) => Stream.Stream<A, E, R>;
  }
>()("t3/scheduledTasks/ScheduledRunOwnership") {}

export const layer = Layer.effect(
  ScheduledRunOwnership,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    const eventStore = yield* OrchestrationEventStore.OrchestrationEventStore;
    // Idempotent; a read before ScheduledTaskService's layer builds must not hit a missing table.
    yield* ensureKeptThreadsTable();
    // Subscribers re-read the whole list, so only the newest change signal matters.
    const chatListChanges = yield* PubSub.sliding<void>(1);

    // The settings read is in memory; a failure there is a defect, not an empty answer.
    const enabled = settings.getSettings.pipe(
      Effect.map((current) => current.t3PanelsScheduled),
      Effect.orDie,
    );

    const snapshotState = Effect.gen(function* () {
      if (!(yield* enabled)) return EMPTY_SCHEDULED_RUN_OWNERSHIP;
      return toOwnershipState(yield* readOwnedRuns());
    }).pipe(Effect.withSpan("ScheduledRunOwnership.snapshotState"));

    const readTriggers = Effect.fn("ScheduledRunOwnership.readTriggers")(function* (
      runIds: ReadonlyArray<RunId>,
    ) {
      if (runIds.length === 0) return [];
      const rows = yield* sql<TriggerRow>`
        SELECT r.run_id AS run_id, m.message_id AS message_id,
          json_extract(m.payload_json, '$.createdBy') AS created_by
        FROM orchestration_v2_projection_runs r
        LEFT JOIN orchestration_v2_projection_messages m
          ON m.message_id = json_extract(r.payload_json, '$.userMessageId')
          AND m.thread_id = r.thread_id
        WHERE r.run_id IN (SELECT value FROM json_each(${runIdsJson(runIds)}))
      `;
      const byRun = new Map(rows.map((row) => [row.run_id, row]));
      return runIds.map((runId) => {
        const row = byRun.get(runId);
        return {
          runId,
          scheduled: row?.message_id != null && isScheduledTaskMessageId(row.message_id),
          createdBy: isActor(row?.created_by) ? row.created_by : null,
        };
      });
    });

    const read = Effect.fn("ScheduledRunOwnership.read")(function* (
      input: ScheduledRunOwnershipInput,
    ) {
      const cursor = yield* eventStore.latestApplicationSequence;
      const owned = yield* readOwnedRuns(
        input.since === undefined ? {} : { sinceSequence: input.since },
      );
      const keptRows = yield* sql<{ thread_id: string }>`
        SELECT thread_id FROM scheduled_task_kept_threads ORDER BY thread_id
      `;
      const requested = input.threadIds ?? [];
      const keyed = requested.length === 0 ? [] : yield* readOwnedRuns({ threadIds: requested });
      const keyedById = new Map(keyed.map((row) => [row.threadId, row]));
      return {
        cursor,
        owned: owned.map((row) => ({
          threadId: row.threadId,
          taskId: row.taskId,
          archived: row.archived,
        })),
        kept: keptRows.map((row) => ThreadId.make(row.thread_id)),
        threads: requested.map((threadId) => {
          const row = keyedById.get(threadId);
          return {
            threadId,
            taskId: row?.taskId ?? null,
            archived: row?.archived ?? false,
          };
        }),
        runs: yield* readTriggers(input.runIds ?? []),
        chatList: yield* readChatListRuns(),
      } satisfies ScheduledRunOwnershipResult;
    });

    const answer = Effect.fn("ScheduledRunOwnership.answer")(function* (
      input: ScheduledRunOwnershipInput,
    ) {
      return yield* sql.withTransaction(read(input)).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        NodeSqliteClient.readOnly,
        Effect.tapError((cause) =>
          Effect.logError("Scheduled run ownership could not be read", { cause }),
        ),
        Effect.mapError(
          (cause) =>
            new ScheduledTaskError({ message: "Could not read scheduled run ownership.", cause }),
        ),
      );
    });

    const setChatList = Effect.fn("ScheduledRunOwnership.setChatList")(function* (
      input: ScheduledRunChatListInput,
    ) {
      const write = Effect.gen(function* () {
        const [run] = yield* readOwnedRuns({ threadIds: [input.threadId] });
        if (run === undefined) return false;
        // The chat-list predicate compares set_at with message created_at as text; both are
        // DateTime.formatIso, so the order holds.
        const setAt = DateTime.formatIso(yield* DateTime.now);
        yield* writeChatListState(
          input.threadId,
          run.taskId,
          input.inChatList ? "in" : "out",
          setAt,
        );
        return true;
      });
      const written = yield* sql.withTransaction(write).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.tapError((cause) =>
          Effect.logError("Scheduled run chat-list move could not be saved", { cause }),
        ),
        Effect.mapError(
          (cause) =>
            new ScheduledTaskError({ message: "Could not move the scheduled run.", cause }),
        ),
      );
      if (!written) {
        return yield* new ScheduledTaskError({ message: "That chat is not a scheduled run." });
      }
      yield* PubSub.publish(chatListChanges, undefined);
    });

    const withChatListPushes = <A, E, R>(
      list: Stream.Stream<A, E, R>,
      reread: Effect.Effect<A, E, R>,
    ): Stream.Stream<A, E, R> =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before the list starts so a move during its first read is not lost.
          const subscription = yield* PubSub.subscribe(chatListChanges);
          return Stream.merge(
            list,
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => reread)),
          );
        }),
      );

    return ScheduledRunOwnership.of({
      enabled,
      snapshotState,
      answer,
      setChatList,
      withChatListPushes,
    });
  }),
);
