import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  type ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";

import {
  SCHEDULED_DELETE_ARCHIVE_CONCURRENCY,
  deleteScheduledTaskArchivingRuns,
} from "./scheduledTaskDelete.ts";

const task: ScheduledTask = {
  id: ScheduledTaskId.make("task:delete"),
  title: "Triage",
  prompt: "Triage new issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project:test"),
  threadId: ThreadId.make("bound"),
  threadMode: "continue",
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

type Shell = { readonly archivedAt: string | null; readonly pinnedAt?: string | null };

/** A delete over these run shells; `archive` fails for the threads in `failing`. */
const fakeDelete = Effect.fn(function* (
  shells: Readonly<Record<string, Shell>>,
  failing: ReadonlyArray<string> = [],
) {
  const steps = yield* Ref.make<ReadonlyArray<string>>([]);
  const step = (name: string) => Ref.update(steps, (all) => [...all, name]);
  const result = yield* Effect.result(
    deleteScheduledTaskArchivingRuns({
      task,
      pause: step("pause"),
      runThreads: Effect.succeed(Object.keys(shells).map((threadId) => ThreadId.make(threadId))),
      keep: (threadId) => step(`keep ${threadId}`),
      getThreadShell: (threadId) => Effect.succeed(shells[threadId] ?? null),
      archive: (threadId) =>
        failing.includes(threadId)
          ? Effect.fail(new ScheduledTaskError({ message: `archive ${threadId} failed` }))
          : step(`archive ${threadId}`),
      deleteRow: step("deleteRow").pipe(Effect.as({ id: task.id })),
    }),
  );
  // Archives run four at a time, so only their set is fixed, not their order.
  const all = yield* Ref.get(steps);
  const archived = all.filter((name) => name.startsWith("archive ")).toSorted();
  return { result, steps: all.filter((name) => !name.startsWith("archive ")), archived };
});

it.effect(
  "archives unstarred owned runs, skips archived ones by archivedAt, keeps the bound chat and starred runs",
  () =>
    Effect.gen(function* () {
      const { result, steps, archived } = yield* fakeDelete({
        r1: { archivedAt: null },
        r2: { archivedAt: "2026-11-15T00:00:00.000Z" },
        r3: { archivedAt: null, pinnedAt: "2026-11-15T00:00:00.000Z" },
        r4: { archivedAt: null, pinnedAt: null },
      });
      assert.isTrue(Result.isSuccess(result));
      assert.deepEqual(steps, ["pause", "keep bound", "deleteRow"]);
      assert.deepEqual(archived, ["archive r1", "archive r4"]);
    }),
);

it.effect("stops on a failed archive: task paused, row kept, count in the error", () =>
  Effect.gen(function* () {
    const { result, steps, archived } = yield* fakeDelete(
      {
        r1: { archivedAt: null },
        r2: { archivedAt: "2026-11-15T00:00:00.000Z" },
        r3: { archivedAt: null },
        r4: { archivedAt: null },
        r5: { archivedAt: null },
        starred: { archivedAt: null, pinnedAt: "2026-11-15T00:00:00.000Z" },
      },
      ["r4"],
    );
    assert.isTrue(Result.isFailure(result));
    const error = Result.isFailure(result) ? result.failure : undefined;
    assert.instanceOf(error, ScheduledTaskError);
    assert.equal(
      error?.message,
      "Archived 4 of 5 runs. The task is paused, not deleted. Delete again to retry.",
    );
    assert.equal(error?.taskId, task.id);
    assert.deepEqual(steps, ["pause", "keep bound"]);
    assert.deepEqual(archived, ["archive r1", "archive r3", "archive r5"]);
  }),
);

it.effect("archives at most four at a time", () =>
  Effect.gen(function* () {
    const inFlight = yield* Ref.make(0);
    const peak = yield* Ref.make(0);
    const full = yield* Deferred.make<void>();
    const threadIds = Array.from({ length: 10 }, (_, i) => ThreadId.make(`r${i}`));
    yield* deleteScheduledTaskArchivingRuns({
      task: { ...task, threadId: null },
      pause: Effect.void,
      runThreads: Effect.succeed(threadIds),
      keep: () => Effect.void,
      getThreadShell: () => Effect.succeed({ archivedAt: null }),
      // Each archive holds its slot until four are in flight at once.
      archive: () =>
        Effect.gen(function* () {
          const now = yield* Ref.updateAndGet(inFlight, (n) => n + 1);
          yield* Ref.update(peak, (max) => Math.max(max, now));
          if (now === SCHEDULED_DELETE_ARCHIVE_CONCURRENCY)
            yield* Deferred.succeed(full, undefined);
          yield* Deferred.await(full);
          yield* Ref.update(inFlight, (n) => n - 1);
        }),
      deleteRow: Effect.succeed({ id: task.id }),
    });
    assert.equal(SCHEDULED_DELETE_ARCHIVE_CONCURRENCY, 4);
    assert.equal(yield* Ref.get(peak), 4);
  }),
);
