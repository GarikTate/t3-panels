import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "./baseSchemas.ts";

export const SCHEDULED_TASK_RUN_THREADS_LIMIT = 50;

export const ScheduledTaskRunThreadStatus = Schema.Literals([
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type ScheduledTaskRunThreadStatus = typeof ScheduledTaskRunThreadStatus.Type;

export const ScheduledTaskRunThread = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  createdAt: IsoDateTime,
  lastRunAt: IsoDateTime,
  runId: Schema.NullOr(RunId),
  status: ScheduledTaskRunThreadStatus,
  unread: Schema.Boolean,
  archived: Schema.Boolean,
});
export type ScheduledTaskRunThread = typeof ScheduledTaskRunThread.Type;

/** The last row of a page; rows run newest first by `lastRunAt`, ties by `threadId` descending. */
export const ScheduledTaskRunThreadsCursor = Schema.Struct({
  lastRunAt: IsoDateTime,
  threadId: ThreadId,
});
export type ScheduledTaskRunThreadsCursor = typeof ScheduledTaskRunThreadsCursor.Type;

/** `limit` defaults to `SCHEDULED_TASK_RUN_THREADS_LIMIT`. */
export const ScheduledTaskListRunThreadsInput = Schema.Struct({
  id: ScheduledTaskId,
  cursor: Schema.optional(ScheduledTaskRunThreadsCursor),
  limit: Schema.optional(Schema.Literals([5, 50])),
  unarchivedOnly: Schema.optional(Schema.Boolean),
});
export type ScheduledTaskListRunThreadsInput = typeof ScheduledTaskListRunThreadsInput.Type;

export const ScheduledTaskListRunThreadsResult = Schema.Struct({
  threads: ForwardCompatibleArray(ScheduledTaskRunThread),
  truncated: Schema.Boolean,
  nextCursor: Schema.NullOr(ScheduledTaskRunThreadsCursor),
});
export type ScheduledTaskListRunThreadsResult = typeof ScheduledTaskListRunThreadsResult.Type;

/** A run status the client does not know yet reads as still running. */
export function scheduledRunThreadStatus(runStatus: string | null): ScheduledTaskRunThreadStatus {
  switch (runStatus) {
    case "completed":
      return "succeeded";
    case "failed":
    case "interrupted":
      return "failed";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    default:
      return "running";
  }
}
