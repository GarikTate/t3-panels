import {
  CommandId,
  type ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { readOwnedRuns, recordKeptThread } from "./scheduledRunOwnershipSql.ts";

/** Each archive is one orchestrator commit; four at a time keeps a long delete short. */
export const SCHEDULED_DELETE_ARCHIVE_CONCURRENCY = 4;

interface ArchiveSteps<ShellError, ArchiveError> {
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<
    { readonly archivedAt: unknown; readonly pinnedAt?: unknown } | null,
    ShellError
  >;
  readonly archive: (threadId: ThreadId) => Effect.Effect<void, ArchiveError>;
}

/**
 * Archives each unstarred run; one already archived (or gone) counts as done. The calling run
 * also counts as done and stays: archiving it would detach its session and end its own turn.
 */
const archiveRuns = Effect.fn("ScheduledTaskDelete.archiveRuns")(function* <
  ShellError,
  ArchiveError,
>(
  steps: ArchiveSteps<ShellError, ArchiveError>,
  taskId: ScheduledTaskId,
  threadIds: ReadonlyArray<ThreadId>,
  caller?: ThreadId,
) {
  const outcomes = yield* Effect.forEach(
    threadIds,
    (threadId) =>
      Effect.gen(function* () {
        if (threadId === caller) return "archived" as const;
        // Archiving an archived thread is refused, so check first instead of matching its error.
        const shell = yield* steps.getThreadShell(threadId);
        if (shell === null || shell.archivedAt != null) return "archived" as const;
        if (shell.pinnedAt != null) return "starred" as const;
        yield* steps.archive(threadId);
        return "archived" as const;
      }).pipe(
        Effect.exit,
        Effect.tap((exit) =>
          Exit.isFailure(exit)
            ? Effect.logError("Could not archive a scheduled run", {
                taskId,
                threadId,
                cause: exit.cause,
              })
            : Effect.void,
        ),
      ),
    { concurrency: SCHEDULED_DELETE_ARCHIVE_CONCURRENCY },
  );
  return {
    archived: outcomes.filter((exit) => Exit.isSuccess(exit) && exit.value === "archived").length,
    total: outcomes.filter((exit) => !(Exit.isSuccess(exit) && exit.value === "starred")).length,
    failures: outcomes.flatMap((exit) => (Exit.isFailure(exit) ? [exit.cause] : [])),
  };
});

/**
 * Design 5.7: pause, keep the bound chat, archive the task's unstarred runs, then delete the
 * row. Any failed archive leaves the task paused and in place, so deleting again finishes it.
 */
export const deleteScheduledTaskArchivingRuns = Effect.fn("ScheduledTaskDelete.delete")(function* <
  ShellError,
  ArchiveError,
>(
  input: ArchiveSteps<ShellError, ArchiveError> & {
    readonly task: ScheduledTask;
    readonly pause: Effect.Effect<void, ScheduledTaskError>;
    readonly runThreads: Effect.Effect<ReadonlyArray<ThreadId>, ScheduledTaskError>;
    readonly keep: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    readonly deleteRow: Effect.Effect<{ readonly id: ScheduledTaskId }, ScheduledTaskError>;
    readonly caller?: ThreadId;
  },
) {
  yield* input.pause;
  if (input.task.threadId !== null) yield* input.keep(input.task.threadId);
  const { archived, total, failures } = yield* archiveRuns(
    input,
    input.task.id,
    yield* input.runThreads,
    input.caller,
  );
  const [failure] = failures;
  if (failure !== undefined) {
    return yield* new ScheduledTaskError({
      message: `Archived ${archived} of ${total} runs. The task is paused, not deleted. Delete again to retry.`,
      taskId: input.task.id,
      cause: Cause.squash(failure),
    });
  }
  return yield* input.deleteRow;
});

/** The fork's delete steps over ScheduledTaskService's own services and run slots. */
export const scheduledTaskDeleteHooks = Effect.fn("ScheduledTaskDelete.hooks")(function* (input: {
  /** ScheduledTaskService's run slots: a run holds its task's for its whole launch. */
  readonly activeRuns: Ref.Ref<ReadonlySet<ScheduledTaskId>>;
  readonly findTask: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
  readonly pause: (id: ScheduledTaskId) => Effect.Effect<unknown, ScheduledTaskError>;
}) {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;

  const switchOn = settings.getSettings.pipe(Effect.map((current) => current.t3PanelsScheduled));

  const archiveSteps = {
    getThreadShell: threadManagement.getThreadShell,
    archive: (threadId: ThreadId) =>
      random.uuidV4().pipe(
        Effect.flatMap((uuid) =>
          threadManagement.dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`server:scheduled-task-delete:${threadId}:${uuid}`),
            threadId,
          }),
        ),
        Effect.asVoid,
      ),
  };

  const runThreads = (taskId: ScheduledTaskId) =>
    readOwnedRuns({ forTask: taskId }).pipe(
      Effect.map((rows) => rows.filter((row) => !row.inChatList).map((row) => row.threadId)),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(
        (cause) =>
          new ScheduledTaskError({ message: "Could not read this task's runs.", taskId, cause }),
      ),
    );

  /** While held, no run of the task can start; refused while a run holds it. */
  const withRunReserved = <A, E, R>(
    id: ScheduledTaskId,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | ScheduledTaskError, R> =>
    Effect.acquireUseRelease(
      Ref.modify(input.activeRuns, (active): readonly [boolean, ReadonlySet<ScheduledTaskId>] => {
        if (active.has(id)) return [false, active];
        const next = new Set(active);
        next.add(id);
        return [true, next];
      }),
      (reserved): Effect.Effect<A, E | ScheduledTaskError, R> =>
        reserved
          ? effect
          : Effect.fail(
              new ScheduledTaskError({
                message: "A run of this task is starting. Try again in a moment.",
                taskId: id,
              }),
            ),
      (reserved) =>
        reserved
          ? Ref.update(input.activeRuns, (active) => {
              const next = new Set(active);
              next.delete(id);
              return next;
            })
          : Effect.void,
    );

  /** With the switch on, `stock` deletes the row only after the task's runs are archived. */
  const deleteTask = (
    id: ScheduledTaskId,
    stock: Effect.Effect<{ readonly id: ScheduledTaskId }, ScheduledTaskError>,
    caller?: ThreadId,
  ) =>
    switchOn.pipe(
      Effect.mapError(
        (cause) =>
          new ScheduledTaskError({ message: "Could not read settings.", taskId: id, cause }),
      ),
      Effect.flatMap((on) =>
        !on
          ? stock
          : withRunReserved(
              id,
              Effect.flatMap(input.findTask(id), (task) =>
                task === null
                  ? stock
                  : deleteScheduledTaskArchivingRuns({
                      task,
                      pause: Effect.asVoid(input.pause(id)),
                      runThreads: runThreads(id),
                      keep: (threadId) =>
                        recordKeptThread(threadId, id).pipe(
                          Effect.provideService(SqlClient.SqlClient, sql),
                          Effect.mapError(
                            (cause) =>
                              new ScheduledTaskError({
                                message: "Could not record the task's chat.",
                                taskId: id,
                                cause,
                              }),
                          ),
                        ),
                      ...archiveSteps,
                      deleteRow: stock,
                      ...(caller === undefined ? {} : { caller }),
                    }),
              ),
            ),
      ),
    );

  /** Read before a deleted chat's tasks go: each bound task's runs. Empty with the switch off. */
  const boundTaskRuns = Effect.fn("ScheduledTaskDelete.boundTaskRuns")(
    function* (threadId: ThreadId) {
      const runs = new Map<ScheduledTaskId, ReadonlyArray<ThreadId>>();
      if (!(yield* switchOn)) return runs;
      const tasks = yield* sql<{ task_id: string }>`
        SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId}
      `;
      for (const { task_id } of tasks) {
        const taskId = ScheduledTaskId.make(task_id);
        runs.set(taskId, yield* runThreads(taskId));
      }
      return runs;
    },
    // The tasks still go; their runs then stay in the chat list, where they can be archived.
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logError("Could not read the runs of a deleted chat's scheduled tasks", {
            threadId,
            cause,
          }).pipe(Effect.as(new Map<ScheduledTaskId, ReadonlyArray<ThreadId>>())),
        ),
      ),
  );

  /** After the rows went; each failed archive is logged and its run stays in the chat list. */
  const archiveRemovedRuns = (
    bound: ReadonlyMap<ScheduledTaskId, ReadonlyArray<ThreadId>>,
    removed: ReadonlyArray<{ readonly task_id: ScheduledTaskId }>,
  ) =>
    Effect.forEach(
      removed,
      ({ task_id }) => archiveRuns(archiveSteps, task_id, bound.get(task_id) ?? []),
      { discard: true },
    );

  return { delete: deleteTask, boundTaskRuns, archiveRemovedRuns };
});
